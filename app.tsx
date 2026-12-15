import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import {
  definePluginApp,
  experimental_Icon,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  describeAccountIssue,
  describeActiveBadge,
  describeMachineSegments,
  describeMachinesRow,
  NO_KEY_HINT,
} from "./src/account-presentation";
import type {
  AccountsStatePayload,
  AccountView,
  HostView,
  serverRpcContract,
} from "./src/shared-contract";

const ACCOUNTS_CHANGED = "accounts-changed";
const BbIcon = experimental_Icon;

/** Tone for an account's issue badge; the wording comes from describeAccountIssue. */
function issueTone(account: AccountView): string {
  if (!account.enabled || account.status === "disabled") return "bg-muted text-muted-foreground";
  if (account.status === "unauthorized" || account.status === "exhausted") {
    return "bg-destructive/15 text-destructive";
  }
  return "bg-amber-500/15 text-amber-500";
}

const btnBase =
  "inline-flex items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 cursor-pointer";
const btnOutline = `${btnBase} h-7 border border-input bg-transparent px-2.5 hover:bg-accent hover:text-accent-foreground`;
const btnPrimary = `${btnBase} h-7 bg-foreground px-3 text-background hover:bg-foreground/90`;
const btnGhost = `${btnBase} h-7 px-2 text-muted-foreground hover:bg-accent hover:text-foreground`;
const inputCls =
  "flex h-8 w-full rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

function AccountsSettingsSection() {
  const rpc = useRpc<typeof serverRpcContract>();
  const [state, setState] = useState<AccountsStatePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  /** Every connected machine, kept across a pinned read so the list survives. */
  const [hostRoster, setHostRoster] = useState<HostView[]>([]);
  /** Null reads the primary machine; a host id re-reads that one instead. */
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);

  const [newLabel, setNewLabel] = useState("");
  const [newApiKey, setNewApiKey] = useState("");
  const [showNewKey, setShowNewKey] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editApiKey, setEditApiKey] = useState("");

  const [customVisionDraft, setCustomVisionDraft] = useState("");
  const [editingCustomVision, setEditingCustomVision] = useState(false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advBaseURL, setAdvBaseURL] = useState("");
  const [advHttp1, setAdvHttp1] = useState(true);
  const [advMaxTurns, setAdvMaxTurns] = useState("300");

  const syncAdvancedDrafts = useCallback((next: AccountsStatePayload) => {
    setAdvBaseURL(next.baseURL);
    setAdvHttp1(next.http1);
    setAdvMaxTurns(String(next.maxTurns));
  }, []);

  const refetch = useCallback(async () => {
    try {
      const next =
        selectedHostId === null
          ? await rpc.call("accounts_list", null)
          : await rpc.call("accounts_host_state", { hostId: selectedHostId });
      setState(next);
      syncAdvancedDrafts(next);
      // A pinned read reports one machine only, so it refreshes that machine's
      // row instead of replacing the roster the Machines line is built from.
      const pinned = selectedHostId === null ? null : (next.hosts[0] ?? null);
      setHostRoster((previous) => {
        if (pinned === null) return next.hosts;
        return previous.some((host) => host.id === pinned.id)
          ? previous.map((host) => (host.id === pinned.id ? pinned : host))
          : [...previous, pinned];
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load accounts");
    } finally {
      setLoading(false);
    }
  }, [rpc, selectedHostId, syncAdvancedDrafts]);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  useRealtime(ACCOUNTS_CHANGED, () => {
    void refetch();
  });

  const hasCooldown = useMemo(
    () => Boolean(state?.accounts.some((a) => a.cooldownUntil && a.cooldownUntil > nowMs)),
    [state, nowMs],
  );

  useEffect(() => {
    if (!hasCooldown) return;
    const timer = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [hasCooldown]);

  const withBusy = async (key: string, fn: () => Promise<void>) => {
    setBusyId(key);
    try {
      await fn();
      setNowMs(Date.now());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const applyNextState = (next: AccountsStatePayload) => {
    if (selectedHostId === null) {
      setState(next);
      setHostRoster(next.hosts);
      syncAdvancedDrafts(next);
      return;
    }
    // Every mutation answers with the primary machine's state; re-read the
    // pinned one so the screen keeps naming the machine the user picked.
    void refetch();
  };

  const handleAdd = (e: FormEvent) => {
    e.preventDefault();
    const cleanKey = newApiKey.trim();
    if (!cleanKey) return;
    void withBusy("add", async () => {
      const next = await rpc.call("accounts_add", {
        ...(newLabel.trim() ? { label: newLabel.trim() } : {}),
        apiKey: cleanKey,
        enabled: true,
      });
      applyNextState(next);
      setNewLabel("");
      setNewApiKey("");
      toast.success("Account added.");
    });
  };

  const guiAccountIds = useMemo(
    () => (state?.accounts ?? []).filter((a) => a.editable).map((a) => a.id),
    [state],
  );

  const moveGuiAccount = (id: string, delta: -1 | 1) => {
    const idx = guiAccountIds.indexOf(id);
    const target = idx + delta;
    if (idx === -1 || target < 0 || target >= guiAccountIds.length) return;
    const nextIds = [...guiAccountIds];
    const [moved] = nextIds.splice(idx, 1);
    nextIds.splice(target, 0, moved!);
    void withBusy(`move:${id}`, async () => {
      applyNextState(await rpc.call("accounts_reorder", { ids: nextIds }));
    });
  };

  const saveEdit = (id: string) => {
    void withBusy(`save:${id}`, async () => {
      const next = await rpc.call("accounts_update", {
        id,
        ...(editLabel.trim() ? { label: editLabel.trim() } : {}),
        ...(editApiKey.trim() ? { apiKey: editApiKey.trim() } : {}),
      });
      applyNextState(next);
      setEditingId(null);
      setEditApiKey("");
    });
  };

  const saveAdvanced = (e: FormEvent) => {
    e.preventDefault();
    const parsedTurns = Number(advMaxTurns);
    if (!Number.isFinite(parsedTurns) || parsedTurns < 1 || parsedTurns > 1000) {
      toast.error("Max steps must be between 1 and 1000.");
      return;
    }
    void withBusy("adv-save", async () => {
      const next = await rpc.call("accounts_set_advanced", {
        baseURL: advBaseURL.trim(),
        http1: advHttp1,
        maxTurns: Math.floor(parsedTurns),
      });
      applyNextState(next);
      toast.success("Saved advanced settings.");
    });
  };

  /** `change` walks the roster; the heading always names the machine shown. */
  const showNextHost = () => {
    if (hostRoster.length === 0) return;
    const current = state?.stateHost?.id ?? null;
    const index = hostRoster.findIndex((host) => host.id === current);
    const nextHost = hostRoster[(index + 1) % hostRoster.length]!;
    setSelectedHostId(nextHost.id);
  };

  const accounts = state?.accounts ?? [];
  const anyIssue = accounts.some(
    (a) => a.status === "cooldown" || a.status === "exhausted" || a.status === "unauthorized",
  );

  const stateHost = state?.stateHost ?? null;
  const machineRoster = hostRoster.length > 0 ? hostRoster : (state?.hosts ?? []);
  const multiHost = machineRoster.length > 1;
  const machine = stateHost === null ? null : (state?.hosts.find((h) => h.id === stateHost.id) ?? null);
  const machineLoginLabel = machine?.localAuthLabel ?? "cmd login";
  // The active account is resolved to a label on the server, so a match here
  // means this machine's own login is the one serving turns.
  const activeHere =
    machine !== null &&
    machine.localAuthPresent &&
    machine.activeLabel !== null &&
    machine.activeLabel === machineLoginLabel;
  const machinePlanLabel =
    accounts.find((a) => a.source === "auth-file" && a.label === machineLoginLabel)?.planLabel ??
    null;
  const machineSegments = describeMachineSegments(machineRoster);
  const machinesRow = describeMachinesRow(machineRoster);
  const machinesNeedKey = machineSegments.some((segment) => segment.status === "no-key");
  const activeBadge = describeActiveBadge(stateHost?.name ?? null, machineRoster.length);

  return (
    <div className="space-y-4">
      {/* BB already titles this section "Accounts"; this line only carries the
          scope, and which machine the per-account state below belongs to. */}
      <p className="flex flex-wrap items-baseline gap-2 text-[11px] text-muted-foreground">
        <span>shared by every host</span>
        {stateHost !== null && multiHost && <span>status: {stateHost.name}</span>}
      </p>

      <form
        onSubmit={handleAdd}
        className="grid gap-2 sm:grid-cols-[150px_1fr_auto]"
      >
        <input
          type="text"
          className={inputCls}
          placeholder="Label (optional)"
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          disabled={busyId !== null}
        />
        <div className="flex gap-1.5">
          <input
            type={showNewKey ? "text" : "password"}
            className={`${inputCls} font-mono`}
            placeholder="Command Code API key (user_...)"
            value={newApiKey}
            onChange={(e) => setNewApiKey(e.target.value)}
            disabled={busyId !== null}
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
        <button
          type="submit"
          className={btnPrimary}
          disabled={busyId !== null || !newApiKey.trim()}
        >
          Add
        </button>
      </form>

      {!loading && accounts.length > 0 && (
        <p className="text-[11px] text-muted-foreground">
          Tried from the top. This list is shared by every environment on this host; a key set in
          one environment's env is added after it, and <code>cmd login</code> last.
        </p>
      )}

      {loading ? (
        <div className="rounded-lg border border-border bg-card px-4 py-5 text-center text-xs text-muted-foreground">
          Loading...
        </div>
      ) : accounts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-5 text-center text-xs text-muted-foreground">
          No API keys yet. Add one above, set <code>COMMANDCODE_API_KEY</code> in an environment,
          or run <code>cmd login</code>.
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {accounts.map((account) => {
            const issue = describeAccountIssue(account, nowMs);
            const guiIdx = guiAccountIds.indexOf(account.id);
            const isEditing = editingId === account.id;
            const metaParts: string[] = [];
            if (account.accountEmail) metaParts.push(account.accountEmail);
            if (account.fiveHourCapUsd !== null && account.fiveHourUsedUsd !== null) {
              metaParts.push(`5h $${account.fiveHourUsedUsd.toFixed(2)}/$${account.fiveHourCapUsd.toFixed(0)}`);
            }
            if (account.weeklyCapUsd !== null && account.weeklyUsedUsd !== null) {
              metaParts.push(`wk $${account.weeklyUsedUsd.toFixed(2)}/$${account.weeklyCapUsd.toFixed(0)}`);
            }
            if (account.monthlyCapUsd !== null && account.monthlyUsedUsd !== null) {
              metaParts.push(`mo $${account.monthlyUsedUsd.toFixed(2)}/$${account.monthlyCapUsd.toFixed(0)}`);
            }

            return (
              <li key={account.id} className="space-y-1.5 px-3.5 py-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <span className="truncate font-medium text-foreground">{account.label}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {account.keyPreview}
                    </span>
                    {account.planLabel && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                        {account.planLabel}
                      </span>
                    )}
                    {account.isCurrentActive && stateHost !== null && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                        {activeBadge}
                      </span>
                    )}
                    {issue && (
                      <span
                        className={`inline-block max-w-[280px] truncate rounded px-1.5 py-0.5 align-bottom text-[10px] font-medium ${issueTone(account)}`}
                        title={issue}
                      >
                        {issue}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    {account.editable && guiAccountIds.length > 1 && (
                      <>
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={busyId !== null || guiIdx <= 0}
                          onClick={() => moveGuiAccount(account.id, -1)}
                          title="Move up"
                        >
                          <BbIcon name="ChevronUp" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          className={btnGhost}
                          disabled={busyId !== null || guiIdx === -1 || guiIdx >= guiAccountIds.length - 1}
                          onClick={() => moveGuiAccount(account.id, 1)}
                          title="Move down"
                        >
                          <BbIcon name="ChevronDown" className="size-3.5" />
                        </button>
                      </>
                    )}
                    {issue !== null && account.enabled && account.status !== "disabled" && (
                      <button
                        type="button"
                        className={btnOutline}
                        disabled={busyId !== null}
                        onClick={() =>
                          void withBusy(`reset:${account.id}`, async () => {
                            applyNextState(
                              await rpc.call("accounts_reset_cooldowns", {
                                fingerprint: account.fingerprint,
                              }),
                            );
                          })
                        }
                      >
                        Reset
                      </button>
                    )}
                    <button
                      type="button"
                      className={btnGhost}
                      disabled={busyId !== null}
                      onClick={() =>
                        void withBusy(`test:${account.id}`, async () => {
                          const res = await rpc.call("accounts_test", { id: account.id });
                          applyNextState(res.state);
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
                          disabled={busyId !== null}
                          onClick={() =>
                            void withBusy(`toggle:${account.id}`, async () => {
                              applyNextState(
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
                          disabled={busyId !== null}
                          onClick={() => {
                            if (isEditing) {
                              setEditingId(null);
                            } else {
                              setEditingId(account.id);
                              setEditLabel(account.label);
                              setEditApiKey("");
                            }
                          }}
                          title="Edit"
                        >
                          <BbIcon name="Pencil" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          className={`${btnGhost} hover:text-destructive`}
                          disabled={busyId !== null}
                          onClick={() =>
                            void withBusy(`remove:${account.id}`, async () => {
                              applyNextState(await rpc.call("accounts_remove", { id: account.id }));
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

                {(metaParts.length > 0 || account.lastError) && (
                  <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                    {metaParts.length > 0 && <span>{metaParts.join(" · ")}</span>}
                    {account.lastError && (
                      <span className="truncate text-destructive/90" title={account.lastError}>
                        {account.lastError}
                      </span>
                    )}
                  </div>
                )}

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
                      disabled={busyId !== null || (!editLabel.trim() && !editApiKey.trim())}
                      onClick={() => saveEdit(account.id)}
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

      {state && (
        <div className="space-y-2 border-t border-border pt-3 text-xs">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium text-foreground">
              {stateHost === null ? "This machine" : `This machine — ${stateHost.name}`}
            </span>
            {multiHost && (
              <button
                type="button"
                className={btnGhost}
                disabled={busyId !== null}
                onClick={showNextHost}
                title="Read another machine's state"
              >
                change
              </button>
            )}
          </div>

          {stateHost === null ? (
            <p className="text-[11px] text-muted-foreground">no host reachable</p>
          ) : (
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="font-medium text-foreground">cmd login</span>
              <span className="font-mono text-[11px] text-muted-foreground">
                ~/.commandcode/auth.json
              </span>
              {machinePlanLabel !== null && (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                  {machinePlanLabel}
                </span>
              )}
              {machine?.localAuthLabel != null && (
                <span className="text-[11px] text-muted-foreground">{machine.localAuthLabel}</span>
              )}
              <span className="text-[11px] text-muted-foreground">
                {machine?.localAuthPresent ? "Present" : "Missing"}
              </span>
              {machine?.localAuthKeyPreview != null && (
                <span className="font-mono text-[11px] text-muted-foreground">
                  {machine.localAuthKeyPreview}
                </span>
              )}
              {activeHere && (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                  Active here
                </span>
              )}
            </div>
          )}

          <label className="flex cursor-pointer items-center justify-between gap-2">
            <span className="text-foreground">Use this machine's login</span>
            <input
              type="checkbox"
              className="size-3.5 accent-foreground"
              checked={state.includeLocalAuth}
              disabled={busyId !== null}
              onChange={(e) => {
                void withBusy("include-local", async () => {
                  applyNextState(
                    await rpc.call("accounts_set_strategy", {
                      strategy: state.strategy,
                      includeLocalAuth: e.target.checked,
                    }),
                  );
                });
              }}
            />
          </label>

          {machinesRow !== null && (
            <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
              <span className="font-medium text-foreground">Machines</span>
              {machineSegments.map((segment, index) => (
                <span key={segment.name} className="flex items-baseline gap-1.5">
                  {index > 0 && <span aria-hidden="true">·</span>}
                  <span className={segment.primary ? "text-foreground" : "text-muted-foreground"}>
                    <span className={segment.primary ? "font-medium" : undefined}>
                      {segment.name}
                    </span>{" "}
                    {segment.detail}
                  </span>
                </span>
              ))}
              {machinesNeedKey && <span>— {NO_KEY_HINT}</span>}
            </p>
          )}
        </div>
      )}

      {state && (
        <div className="space-y-2 border-t border-border pt-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">Vision model</span>
            <select
              className="h-7 max-w-[300px] rounded-md border border-input bg-background px-2 text-xs text-foreground"
              value={
                editingCustomVision
                  ? "__custom__"
                  : state.visionModel === "same" ||
                      state.visionModel === "auto" ||
                      state.visionModel === "off" ||
                      state.visionModelOptions.some((o) => o.id === state.visionModel)
                    ? state.visionModel
                    : "__custom__"
              }
              disabled={busyId !== null}
              onChange={(e) => {
                const val = e.target.value;
                if (val === "__custom__") {
                  setEditingCustomVision(true);
                  setCustomVisionDraft(
                    state.visionModel !== "same" &&
                      state.visionModel !== "auto" &&
                      state.visionModel !== "off"
                      ? state.visionModel
                      : "",
                  );
                  return;
                }
                setEditingCustomVision(false);
                void withBusy("vision-model", async () => {
                  applyNextState(await rpc.call("accounts_set_vision_model", { visionModel: val }));
                });
              }}
            >
              <option value="same">Same as text model</option>
              <option value="auto">Auto (fallback for text-only)</option>
              {state.visionModelOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.displayName}
                </option>
              ))}
              <option value="off">Off</option>
              <option value="__custom__">
                {state.visionModel !== "same" &&
                state.visionModel !== "auto" &&
                state.visionModel !== "off" &&
                !state.visionModelOptions.some((o) => o.id === state.visionModel)
                  ? state.visionModel
                  : "Custom..."}
              </option>
            </select>
          </div>

          {(editingCustomVision ||
            (state.visionModel !== "same" &&
              state.visionModel !== "auto" &&
              state.visionModel !== "off" &&
              !state.visionModelOptions.some((o) => o.id === state.visionModel))) && (
            <div className="flex items-center gap-2 pt-1">
              <input
                type="text"
                className={`${inputCls} max-w-xs font-mono`}
                placeholder="e.g. deepseek/deepseek-v4.1-flash"
                value={editingCustomVision ? customVisionDraft : state.visionModel}
                onChange={(e) => {
                  setEditingCustomVision(true);
                  setCustomVisionDraft(e.target.value);
                }}
              />
              <button
                type="button"
                className={btnPrimary}
                disabled={busyId !== null || !customVisionDraft.trim()}
                onClick={() =>
                  void withBusy("vision-custom", async () => {
                    applyNextState(
                      await rpc.call("accounts_set_vision_model", {
                        visionModel: customVisionDraft.trim(),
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
      )}

      {state && (
        <div className="border-t border-border pt-2 text-xs">
          <button
            type="button"
            className="flex w-full cursor-pointer items-center justify-between py-1.5 font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <span>Advanced</span>
            <BbIcon
              name={advancedOpen ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
            />
          </button>

          {advancedOpen && (
            <form
              onSubmit={saveAdvanced}
              className="space-y-3 pt-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-foreground">Account selection</span>
                <select
                  className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  value={state.strategy}
                  disabled={busyId !== null}
                  onChange={(e) => {
                    const nextStrategy =
                      e.target.value === "round-robin" ? "round-robin" : "failover";
                    void withBusy("strategy", async () => {
                      applyNextState(
                        await rpc.call("accounts_set_strategy", { strategy: nextStrategy }),
                      );
                    });
                  }}
                >
                  <option value="failover">Failover (top ready account)</option>
                  <option value="round-robin">Round-robin (rotate)</option>
                </select>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-foreground">Gateway URL</span>
                <input
                  type="text"
                  className={`${inputCls} max-w-[260px] font-mono`}
                  value={advBaseURL}
                  onChange={(e) => setAdvBaseURL(e.target.value)}
                  disabled={busyId !== null}
                />
              </div>

              <label className="flex cursor-pointer items-center justify-between gap-2">
                <span className="text-foreground">Force HTTP/1.1 keep-alive</span>
                <input
                  type="checkbox"
                  className="size-3.5 accent-foreground"
                  checked={advHttp1}
                  onChange={(e) => setAdvHttp1(e.target.checked)}
                  disabled={busyId !== null}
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
                  disabled={busyId !== null}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className={btnOutline}
                    disabled={busyId !== null}
                    onClick={() => void withBusy("refresh", refetch)}
                  >
                    Refresh
                  </button>
                  {anyIssue && (
                    <button
                      type="button"
                      className={btnOutline}
                      disabled={busyId !== null}
                      onClick={() =>
                        void withBusy("reset-all", async () => {
                          applyNextState(await rpc.call("accounts_reset_cooldowns", {}));
                          toast.success("Cooldowns cleared.");
                        })
                      }
                    >
                      Reset cooldowns
                    </button>
                  )}
                </div>
                <button type="submit" className={btnPrimary} disabled={busyId !== null}>
                  Save
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "accounts",
    title: "Accounts",
    component: AccountsSettingsSection,
  });
});
