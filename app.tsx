import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  Fragment,
  type FormEvent,
} from "react";
import { toast } from "sonner";
import {
  definePluginApp,
  experimental_Icon,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  describeAccountRow,
  describeLocalLoginRow,
  describeMachineOption,
  describeMachineState,
  poolAccountRows,
} from "./src/account-presentation";
import type {
  AccountsStatePayload,
  AccountView,
  HostView,
  serverRpcContract,
} from "./src/shared-contract";

const ACCOUNTS_CHANGED = "accounts-changed";
const BbIcon = experimental_Icon;

const btnBase =
  "inline-flex items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 cursor-pointer";
const btnOutline = `${btnBase} h-7 border border-input bg-transparent px-2.5 hover:bg-accent hover:text-accent-foreground`;
const btnPrimary = `${btnBase} h-7 bg-foreground px-3 text-background hover:bg-foreground/90`;
const btnGhost = `${btnBase} h-7 px-2 text-muted-foreground hover:bg-accent hover:text-foreground`;
const inputCls =
  "flex h-8 w-full rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";
/** `in use` / `cmd login` and the rest of the machine's state, in one grid. */
const rowGrid = "grid grid-cols-[76px_1fr] items-baseline gap-x-3 gap-y-1.5 text-xs";

type AccountsRpc = ReturnType<typeof useRpc<typeof serverRpcContract>>;

/**
 * What both settings sections read. The two are registered separately and bb
 * mounts each of them on its own, so a per-component hook would ask the server
 * for the same payload twice on every change. The snapshot lives at module
 * scope instead: the first section to render attaches the RPC client, every
 * section reads the same snapshot, and refreshes that land together share one
 * request.
 */
interface AccountsSnapshot {
  state: AccountsStatePayload | null;
  loading: boolean;
  /** The control a request is running for, so every section can disable. */
  busy: string | null;
  /** One clock for the whole screen: the cooldowns count down together. */
  now: number;
  /** Every connected machine, kept across a pinned read so the picker keeps its options. */
  roster: HostView[];
  /** Null reports on the first machine that answers; an id pins the screen to that one. */
  pinnedHostId: string | null;
}

let snapshot: AccountsSnapshot = {
  state: null,
  loading: true,
  busy: null,
  now: Date.now(),
  roster: [],
  pinnedHostId: null,
};

const listeners = new Set<() => void>();
let client: AccountsRpc | null = null;
let inFlight: Promise<void> | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

function emit(patch: Partial<AccountsSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // The clock follows the subscribers: a section that unmounts keeps counting
  // for the others, and the last one to leave stops it.
  ticker ??= setInterval(() => emit({ now: Date.now() }), 5_000);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  };
}

/** The machines the picker offers, with one machine's row replaced in place. */
function mergeHost(roster: ReadonlyArray<HostView>, host: HostView): HostView[] {
  return roster.some((entry) => entry.id === host.id)
    ? roster.map((entry) => (entry.id === host.id ? host : entry))
    : [...roster, host];
}

async function load(): Promise<void> {
  const rpc = client;
  if (rpc === null) return;
  const pinnedHostId = snapshot.pinnedHostId;
  try {
    const next =
      pinnedHostId === null
        ? await rpc.call("accounts_list", null)
        : await rpc.call("accounts_host_state", { hostId: pinnedHostId });
    // A pinned read reports one machine only, so it refreshes that machine's
    // row instead of replacing the roster the picker is built from.
    const pinned = pinnedHostId === null ? null : (next.hosts[0] ?? null);
    emit({
      state: next,
      loading: false,
      now: Date.now(),
      roster: pinned === null ? next.hosts : mergeHost(snapshot.roster, pinned),
    });
  } catch (err) {
    emit({ loading: false });
    toast.error(err instanceof Error ? err.message : "Failed to load accounts");
  }
  // A machine picked while this request was in flight is not in the answer, so
  // it gets its own read instead of leaving the rows on the previous machine.
  if (snapshot.pinnedHostId !== pinnedHostId) await load();
}

/** Sections that refresh in the same tick wait on one request, not two. */
function refresh(): Promise<void> {
  inFlight ??= load().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

function useAccountsState() {
  const rpc = useRpc<typeof serverRpcContract>();
  const current = useSyncExternalStore(subscribe, () => snapshot);

  useEffect(() => {
    client = rpc;
    void refresh();
  }, [rpc]);

  useRealtime(ACCOUNTS_CHANGED, () => {
    void refresh();
  });

  const selectHost = useCallback((hostId: string | null) => {
    emit({ pinnedHostId: hostId });
    void refresh();
  }, []);

  const withBusy = useCallback(async (key: string, fn: () => Promise<void>) => {
    emit({ busy: key });
    try {
      await fn();
      emit({ now: Date.now() });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      emit({ busy: null });
    }
  }, []);

  /**
   * Adopt a mutation's answer. Every mutation reports the first machine that
   * answered, so a pinned read has to ask again instead.
   */
  const applyNext = useCallback((next: AccountsStatePayload) => {
    if (snapshot.pinnedHostId !== null) {
      void refresh();
      return;
    }
    emit({ state: next, roster: next.hosts, now: Date.now() });
  }, []);

  return {
    rpc,
    state: current.state,
    loading: current.loading,
    busy: current.busy,
    now: current.now,
    roster: current.roster,
    pinnedHostId: current.pinnedHostId,
    selectHost,
    refetch: refresh,
    withBusy,
    applyNext,
  };
}

/**
 * The machines the section can report on. `stateHost` is the machine the
 * payload answered for; a machine that never answered still keeps its place in
 * `hosts`, so the row can say it is offline instead of vanishing.
 */
function reportedMachine(payload: AccountsStatePayload | null): HostView | null {
  const stateHost = payload?.stateHost ?? null;
  if (stateHost === null) return null;
  return payload?.hosts.find((host) => host.id === stateHost.id) ?? null;
}

/**
 * The shared list: the keys every machine can serve a turn with, and the fold at
 * its end for the knobs the server keeps once for all of them.
 */
function AccountsSection() {
  const { rpc, state, loading, busy, withBusy, applyNext } = useAccountsState();

  const [newLabel, setNewLabel] = useState("");
  const [newApiKey, setNewApiKey] = useState("");
  const [showNewKey, setShowNewKey] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editApiKey, setEditApiKey] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // `auth-file` is a machine's own login, reported by `Machine state`; the
  // shared list draws the keys it actually holds.
  const rows = useMemo(() => poolAccountRows(state?.accounts ?? []), [state]);
  // Only stored keys have an order to change; env keys are read-only and trail
  // the list.
  const orderableIds = useMemo(
    () => rows.filter((account) => account.editable).map((account) => account.id),
    [rows],
  );

  const handleAdd = (e: FormEvent) => {
    e.preventDefault();
    const cleanKey = newApiKey.trim();
    if (!cleanKey) return;
    void withBusy("add", async () => {
      applyNext(
        await rpc.call("accounts_add", {
          ...(newLabel.trim() ? { label: newLabel.trim() } : {}),
          apiKey: cleanKey,
          enabled: true,
        }),
      );
      setNewLabel("");
      setNewApiKey("");
      toast.success("Account added.");
    });
  };

  const move = (id: string, delta: -1 | 1) => {
    const index = orderableIds.indexOf(id);
    const target = index + delta;
    if (index === -1 || target < 0 || target >= orderableIds.length) return;
    const nextIds = [...orderableIds];
    const [moved] = nextIds.splice(index, 1);
    nextIds.splice(target, 0, moved!);
    void withBusy(`move:${id}`, async () => {
      applyNext(await rpc.call("accounts_reorder", { ids: nextIds }));
    });
  };

  const saveEdit = (account: AccountView) => {
    void withBusy(`save:${account.id}`, async () => {
      applyNext(
        await rpc.call("accounts_update", {
          id: account.id,
          ...(editLabel.trim() ? { label: editLabel.trim() } : {}),
          ...(editApiKey.trim() ? { apiKey: editApiKey.trim() } : {}),
        }),
      );
      setEditingId(null);
      setEditApiKey("");
    });
  };

  return (
    <div className="space-y-3">
      <form onSubmit={handleAdd} className="grid gap-2 sm:grid-cols-[150px_1fr_auto]">
        <input
          type="text"
          className={inputCls}
          placeholder="Label (optional)"
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          disabled={busy !== null}
        />
        <div className="flex gap-1.5">
          <input
            type={showNewKey ? "text" : "password"}
            className={`${inputCls} font-mono`}
            placeholder="Command Code API key (user_...)"
            value={newApiKey}
            onChange={(e) => setNewApiKey(e.target.value)}
            disabled={busy !== null}
          />
          <button
            type="button"
            className={btnGhost}
            onClick={() => setShowNewKey((v) => !v)}
            title={showNewKey ? "Hide key" : "Show key"}
          >
            <BbIcon name={showNewKey ? "EyeOff" : "Eye"} className="size-3.5" />
          </button>
        </div>
        <button type="submit" className={btnPrimary} disabled={busy !== null || !newApiKey.trim()}>
          Add
        </button>
      </form>

      {loading ? (
        <div className="rounded-lg border border-border bg-card px-4 py-5 text-center text-xs text-muted-foreground">
          Loading...
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-5 text-center text-xs text-muted-foreground">
          No accounts
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {rows.map((account) => {
            const index = orderableIds.indexOf(account.id);
            const isEditing = editingId === account.id;
            // The list owns the key, not the machine, so it says the two things
            // that are true of the key anywhere: disabled, or rejected.
            const facts = describeAccountRow(account);
            const ink = facts.muted ? "text-muted-foreground" : "text-foreground";
            return (
              <li key={account.id} className="space-y-1.5 px-3.5 py-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    {account.source === "env" && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        env
                      </span>
                    )}
                    <span className={`truncate font-medium ${ink}`}>{account.label}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {account.keyPreview}
                    </span>
                    {account.planLabel && (
                      <span
                        className={`rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium ${ink}`}
                      >
                        {account.planLabel}
                      </span>
                    )}
                    {facts.badge !== null && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {facts.badge}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    {account.editable && orderableIds.length > 1 && (
                      <>
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={busy !== null || index <= 0}
                          onClick={() => move(account.id, -1)}
                          title="Move up"
                        >
                          <BbIcon name="ChevronUp" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={busy !== null || index === -1 || index >= orderableIds.length - 1}
                          onClick={() => move(account.id, 1)}
                          title="Move down"
                        >
                          <BbIcon name="ChevronDown" className="size-3.5" />
                        </button>
                      </>
                    )}
                    {/* A key's reachability is a property of the key, so it is
                        answered here for env keys as well as stored ones. */}
                    <button
                      type="button"
                      className={btnGhost}
                      disabled={busy !== null}
                      onClick={() =>
                        void withBusy(`test:${account.id}`, async () => {
                          const res = await rpc.call("accounts_test", { id: account.id });
                          applyNext(res.state);
                          if (res.ok) toast.success(`${account.label}: ${res.message}`);
                          else toast.error(`${account.label}: ${res.message}`);
                        })
                      }
                      title="Test key"
                    >
                      Test
                    </button>
                    {account.editable && (
                      <>
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={busy !== null}
                          onClick={() =>
                            void withBusy(`toggle:${account.id}`, async () => {
                              applyNext(
                                await rpc.call("accounts_update", {
                                  id: account.id,
                                  enabled: !account.enabled,
                                }),
                              );
                            })
                          }
                        >
                          {account.enabled ? "Disable" : "Enable"}
                        </button>
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={busy !== null}
                          onClick={() => {
                            if (isEditing) {
                              setEditingId(null);
                              return;
                            }
                            setEditingId(account.id);
                            setEditLabel(account.label);
                            setEditApiKey("");
                          }}
                          title="Edit"
                        >
                          <BbIcon name="Pencil" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          className={`${btnGhost} hover:text-destructive`}
                          disabled={busy !== null}
                          onClick={() =>
                            void withBusy(`remove:${account.id}`, async () => {
                              applyNext(await rpc.call("accounts_remove", { id: account.id }));
                            })
                          }
                          title="Remove"
                        >
                          <BbIcon name="Trash2" className="size-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {isEditing && account.editable && (
                  <div className="grid gap-2 pt-1.5 sm:grid-cols-[160px_1fr_auto]">
                    <input
                      type="text"
                      className={inputCls}
                      placeholder="Label"
                      value={editLabel}
                      onChange={(e) => setEditLabel(e.target.value)}
                    />
                    <input
                      type="password"
                      className={`${inputCls} font-mono`}
                      placeholder="New API key (optional)"
                      value={editApiKey}
                      onChange={(e) => setEditApiKey(e.target.value)}
                    />
                    <button
                      type="button"
                      className={btnPrimary}
                      disabled={busy !== null || (!editLabel.trim() && !editApiKey.trim())}
                      onClick={() => saveEdit(account)}
                    >
                      Save
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* Folded away: these knobs are the server's, not this machine's, and no
          turn on this screen needs them. */}
      <div className="border-t border-border pt-2 text-xs">
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between py-1.5 font-medium text-muted-foreground hover:text-foreground"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span>Advanced</span>
          {/* One glyph, folded: `ChevronDown` is already drawn elsewhere in this
              screen, so the collapsed state is that same icon turned upright
              rather than a second name that may not resolve. */}
          <BbIcon
            name="ChevronDown"
            className={`size-3.5 transition-transform ${advancedOpen ? "" : "-rotate-90"}`}
          />
        </button>
        {advancedOpen && (
          <div className="pt-2">
            <AdvancedSection />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The state of the machine the picker points at, plus the one thing that machine
 * can still do about it: copy its `cmd login` key into the shared list. Nothing
 * here is a setting, so nothing here travels between machines. The section is
 * named for the state it reports rather than for "this machine", because the
 * picker can point at another one.
 */
function MachineStateSection() {
  const { rpc, state, busy, now, roster, pinnedHostId, selectHost, refetch, withBusy, applyNext } =
    useAccountsState();

  const machine = reportedMachine(state);
  const login = describeLocalLoginRow(machine);
  const machineState = describeMachineState(state?.accounts ?? [], machine, now);
  // The plan belongs to the key, and the list is where a key's plan is known.
  // The masked preview is what the machine reports and what the list shows, so
  // it is the join either side already has.
  const imported =
    login.keyPreview === null
      ? null
      : ((state?.accounts ?? []).find((account) => account.keyPreview === login.keyPreview) ?? null);
  const importing = machine !== null && busy === `import:${machine.id}`;

  const importLogin = () => {
    if (machine === null || state === null) return;
    void withBusy(`import:${machine.id}`, async () => {
      const before = new Set(state.accounts.map((account) => account.fingerprint));
      const next = await rpc.call("accounts_import_local", { hostId: machine.id });
      applyNext(next);
      // Importing a key that is already listed is a success with nothing to
      // say; only a key that just arrived is worth a toast.
      const added = next.accounts.find((account) => !before.has(account.fingerprint));
      if (added) toast.success(`Imported ${added.label}.`);
    });
  };

  return (
    <div className="space-y-3">
      {/* The row outlives the machine it points at: pinning one that stops
          answering must still leave a way back to the others. `Refresh` is the
          only way to re-read plans and usage, so it is here even for one
          machine. */}
      <div className="flex items-center gap-2">
        {roster.length > 1 ? (
          <select
            className="h-7 max-w-[320px] rounded-md border border-input bg-background px-2 text-xs text-foreground"
            value={pinnedHostId ?? machine?.id ?? roster[0]?.id ?? ""}
            aria-label="Machine"
            disabled={busy !== null}
            onChange={(e) => selectHost(e.target.value)}
          >
            {roster.map((host) => (
              <option key={host.id} value={host.id}>
                {describeMachineOption(host)}
              </option>
            ))}
          </select>
        ) : (
          <span className="truncate text-xs text-muted-foreground">
            {state === null
              ? "Loading..."
              : machine === null
                ? "no host reachable"
                : describeMachineOption(machine)}
          </span>
        )}
        <button
          type="button"
          className={`${btnOutline} ml-auto shrink-0`}
          disabled={busy !== null}
          onClick={() => void withBusy("refresh", refetch)}
          title="Read plans and usage again"
        >
          Refresh
        </button>
      </div>

      {machine !== null && state !== null && (
        <div className={rowGrid}>
          <span className="text-muted-foreground">in use</span>
          <span className="text-foreground">{machineState.serving ?? "—"}</span>

          <span className="text-muted-foreground">cmd login</span>
          <span className="flex flex-wrap items-center gap-2">
            {login.state === "missing" ? (
              <span className="text-muted-foreground">Missing</span>
            ) : (
              <>
                <span className="truncate font-medium text-foreground">
                  {login.label ?? "cmd login"}
                </span>
                {login.keyPreview !== null && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {login.keyPreview}
                  </span>
                )}
                {imported?.planLabel && (
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                    {imported.planLabel}
                  </span>
                )}
              </>
            )}
            <button
              type="button"
              className={btnOutline}
              disabled={busy !== null || login.state === "missing"}
              onClick={importLogin}
              title={
                login.state === "missing"
                  ? "Run `cmd login` on this machine first"
                  : "Copy this key into the shared list"
              }
            >
              {importing ? "Importing..." : "Import"}
            </button>
          </span>

          {machineState.cooling.map((row, index) => (
            <Fragment key={row.fingerprint}>
              <span className="text-muted-foreground">{index === 0 ? "cooling" : ""}</span>
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-foreground">{row.label}</span>
                <span className="font-mono text-[11px] text-muted-foreground">{row.detail}</span>
                {/* A cooldown is recorded by the machine that hit it, so the
                    control that clears it belongs to that machine's row. */}
                <button
                  type="button"
                  className={btnOutline}
                  disabled={busy !== null}
                  onClick={() =>
                    void withBusy(`reset:${row.fingerprint}`, async () => {
                      applyNext(
                        await rpc.call("accounts_reset_cooldowns", {
                          fingerprint: row.fingerprint,
                        }),
                      );
                    })
                  }
                  title="Clear this key's cooldown"
                >
                  Reset
                </button>
                {index === machineState.cooling.length - 1 && machineState.cooling.length > 1 && (
                  <button
                    type="button"
                    className={btnOutline}
                    disabled={busy !== null}
                    onClick={() =>
                      void withBusy("reset-all", async () => {
                        applyNext(await rpc.call("accounts_reset_cooldowns", {}));
                        toast.success("Cooldowns cleared.");
                      })
                    }
                    title="Clear every cooldown on this machine"
                  >
                    Reset cooldowns
                  </button>
                )}
              </span>
            </Fragment>
          ))}

          {machineState.invalid.length > 0 && (
            <>
              <span className="text-muted-foreground">invalid</span>
              <span className="text-destructive">{machineState.invalid.join("   ·   ")}</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The knobs that are the same on every machine, because the server holds them. */
function AdvancedSection() {
  const { rpc, state, busy, withBusy, applyNext } = useAccountsState();

  const [advBaseURL, setAdvBaseURL] = useState("");
  const [advHttp1, setAdvHttp1] = useState(true);
  const [advMaxTurns, setAdvMaxTurns] = useState("300");
  const [customVision, setCustomVision] = useState("");
  const [editingCustomVision, setEditingCustomVision] = useState(false);

  // Only a changed server value rewrites a draft: a realtime refresh must not
  // overwrite what is half-typed here.
  const savedBaseURL = state?.baseURL;
  const savedHttp1 = state?.http1;
  const savedMaxTurns = state?.maxTurns;
  useEffect(() => {
    if (savedBaseURL === undefined || savedHttp1 === undefined || savedMaxTurns === undefined) {
      return;
    }
    setAdvBaseURL(savedBaseURL);
    setAdvHttp1(savedHttp1);
    setAdvMaxTurns(String(savedMaxTurns));
  }, [savedBaseURL, savedHttp1, savedMaxTurns]);

  const saveAdvanced = (e: FormEvent) => {
    e.preventDefault();
    const parsedTurns = Number(advMaxTurns);
    if (!Number.isFinite(parsedTurns) || parsedTurns < 1 || parsedTurns > 1000) {
      toast.error("Max steps must be between 1 and 1000.");
      return;
    }
    void withBusy("adv-save", async () => {
      applyNext(
        await rpc.call("accounts_set_advanced", {
          baseURL: advBaseURL.trim(),
          http1: advHttp1,
          maxTurns: Math.floor(parsedTurns),
        }),
      );
      toast.success("Saved advanced settings.");
    });
  };

  if (state === null) {
    return <p className="text-xs text-muted-foreground">Loading...</p>;
  }

  const visionIsCustom =
    state.visionModel !== "same" &&
    state.visionModel !== "auto" &&
    state.visionModel !== "off" &&
    !state.visionModelOptions.some((option) => option.id === state.visionModel);

  return (
    <form onSubmit={saveAdvanced} className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-foreground">Account selection</span>
        <select
          className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          value={state.strategy}
          disabled={busy !== null}
          onChange={(e) => {
            const strategy = e.target.value === "round-robin" ? "round-robin" : "failover";
            void withBusy("strategy", async () => {
              applyNext(await rpc.call("accounts_set_strategy", { strategy }));
            });
          }}
        >
          <option value="failover">Failover</option>
          <option value="round-robin">Round-robin</option>
        </select>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-foreground">Vision model</span>
          <select
            className="h-7 max-w-[300px] rounded-md border border-input bg-background px-2 text-xs text-foreground"
            value={
              editingCustomVision
                ? "__custom__"
                : state.visionModel === "same" ||
                    state.visionModel === "auto" ||
                    state.visionModel === "off" ||
                    state.visionModelOptions.some((option) => option.id === state.visionModel)
                  ? state.visionModel
                  : "__custom__"
            }
            disabled={busy !== null}
            onChange={(e) => {
              const value = e.target.value;
              if (value === "__custom__") {
                setEditingCustomVision(true);
                setCustomVision(visionIsCustom ? state.visionModel : "");
                return;
              }
              setEditingCustomVision(false);
              void withBusy("vision-model", async () => {
                applyNext(await rpc.call("accounts_set_vision_model", { visionModel: value }));
              });
            }}
          >
            <option value="same">Same as text model</option>
            <option value="auto">Auto</option>
            {state.visionModelOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.displayName}
              </option>
            ))}
            <option value="off">Off</option>
            <option value="__custom__">
              {visionIsCustom ? state.visionModel : "Custom..."}
            </option>
          </select>
        </div>

        {(editingCustomVision || visionIsCustom) && (
          <div className="flex items-center gap-2">
            <input
              type="text"
              className={`${inputCls} max-w-xs font-mono`}
              placeholder="e.g. deepseek/deepseek-v4.1-flash"
              value={editingCustomVision ? customVision : state.visionModel}
              onChange={(e) => {
                setEditingCustomVision(true);
                setCustomVision(e.target.value);
              }}
            />
            <button
              type="button"
              className={btnPrimary}
              disabled={busy !== null || !customVision.trim()}
              onClick={() =>
                void withBusy("vision-custom", async () => {
                  applyNext(
                    await rpc.call("accounts_set_vision_model", {
                      visionModel: customVision.trim(),
                    }),
                  );
                  setEditingCustomVision(false);
                })
              }
            >
              Save
            </button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-foreground">Gateway URL</span>
        <input
          type="text"
          className={`${inputCls} max-w-[260px] font-mono`}
          value={advBaseURL}
          onChange={(e) => setAdvBaseURL(e.target.value)}
          disabled={busy !== null}
        />
      </div>

      <label className="flex cursor-pointer items-center justify-between gap-2">
        <span className="text-foreground">Force HTTP/1.1 keep-alive</span>
        <input
          type="checkbox"
          className="size-3.5 accent-foreground"
          checked={advHttp1}
          onChange={(e) => setAdvHttp1(e.target.checked)}
          disabled={busy !== null}
        />
      </label>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-foreground">Max steps per turn</span>
        <input
          type="number"
          min={1}
          max={1000}
          className={`${inputCls} max-w-[100px] font-mono`}
          value={advMaxTurns}
          onChange={(e) => setAdvMaxTurns(e.target.value)}
          disabled={busy !== null}
        />
      </div>

      <div className="flex justify-end pt-1">
        <button type="submit" className={btnPrimary} disabled={busy !== null}>
          Save
        </button>
      </div>
    </form>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "accounts",
    title: "Accounts",
    component: AccountsSection,
  });
  app.slots.settingsSection({
    id: "this-machine",
    title: "Machine state",
    component: MachineStateSection,
  });
});
