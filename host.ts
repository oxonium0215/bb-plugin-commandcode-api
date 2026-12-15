import { randomUUID } from "node:crypto";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  BRIDGE_INBOUND_REQUEST_METHODS,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  createBridgeLineHandler,
  createPendingToolCallTracker,
  decodeBridgeJsonRpcResponse,
  experimental_defineProviderBridge,
  initializeParamsSchema,
  modelListParamsSchema,
  providerMaintenanceParamsSchema,
  runBridgeRequest,
  skillsConfigureParamsSchema,
  threadBackgroundTaskStopParamsSchema,
  threadDiscardParamsSchema,
  threadForkParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type BridgeErrorData,
  type BridgeJsonRpcResponse,
  type JsonRpcMessage,
  type PromptInput,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import { describePoolStatus } from "./src/account-presentation.js";
import {
  getSyncedAccounts,
  pushedAccountsFile,
  setPushedAccountsDir,
  writePushedAccounts,
} from "./src/pool-cache.js";
import {
  AccountStateStore,
  ensureAccountPlans,
  fingerprintKey,
  resolveSharedStateFile,
} from "./src/account-state.js";
import { runAgentTurn, type LiveThreadSession } from "./src/agent.js";
import {
  readLocalAuthKey,
  readLocalAuthMetadata,
  resolveCommandCodeAccountPool,
} from "./src/auth.js";
import { parseProviderCheckpointId, resolveCheckpointSlice } from "./src/checkpoints.js";
import { PROVIDER_FORK_CAPABILITY, PROVIDER_PERMISSION_MODES } from "./src/capabilities.js";
import { trimTrailingDanglingToolCalls } from "./src/tool-repair.js";
import { initBackground, reconcileOnStart, stopBackgroundTask } from "./src/background.js";
import { CC_VERSION, DEFAULT_BASE_URL } from "./src/constants.js";
import { withNoTurnFallback } from "./src/deltas.js";
import { orphanedSessionOnRestart } from "./src/session-gc.js";
import {
  readApprovalResolution,
  SessionGrantStore,
  type ApprovalAnswer,
} from "./src/approvals.js";
import { buildThreadIdentityDeltas } from "./src/identity.js";
import { describeError, logWarn } from "./src/log.js";
import { probeGatewayApiKey } from "./src/gateway.js";
import { listAccessibleModels, toAvailableModels, withSelectedModel } from "./src/models.js";
import { detectAccountPlan, formatUsageResult, isPlanCacheFresh } from "./src/plan.js";
import { isStoredThreadRestorable, ThreadSessionStore } from "./src/session-store.js";
import { hostRpcContract } from "./src/shared-contract.js";
import { skillRegistry } from "./src/skills.js";
import { handleBridgeNotification } from "./src/notifications.js";

const requestEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.unknown().optional(),
});

const notificationEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  params: z.unknown().optional(),
});

/**
 * BB's inbound notifications: a turn-wide cancel and a session replacement.
 * Both used to be dropped on the floor, which left a stopped turn running and
 * kept history that BB had already discarded.
 */
function handleInboundNotification(notification: { method: string; params?: unknown }) {
  handleBridgeNotification(notification, {
    cancelTurn(requestId) {
      for (const session of liveSessions.values()) {
        if (!session.running) continue;
        if (requestId !== undefined && session.activeTurnRequestId !== requestId) continue;
        session.activeAbort?.abort();
        toolCallTracker.resolvePendingToolCalls(session, "Turn cancelled");
        return true;
      }
      return false;
    },
    sessionReplaced(info) {
      const session = [...liveSessions.values()].find(
        (candidate) =>
          (info.threadId !== undefined && candidate.threadId === info.threadId) ||
          (info.providerThreadId !== undefined &&
            info.providerThreadId !== null &&
            candidate.providerThreadId === info.providerThreadId),
      );
      if (!session || !info.contextLost) return;
      session.messages = [];
      getStore().remove(session.providerThreadId);
      logWarn(
        `BB replaced session ${session.providerThreadId} (${info.reason ?? "no reason"}); history dropped`,
      );
    },
    log(message) {
      logWarn(message);
    },
  });
}

const io = createBridgeIo<JsonRpcMessage>();
const sendNotification = (method: string, params: unknown) => {
  io.send({ jsonrpc: "2.0", method, params } as unknown as JsonRpcMessage);
};

const emitDeltas = (threadId: string, deltas: ThreadDelta[]) => {
  if (deltas.length === 0) return;
  // Items carry no turn id (see the delta note in runAgentTurn), so BB has to
  // resolve their scope itself. When it cannot — a thread whose assembly state
  // has drifted — the fallback turns the drop into a visible thread event.
  sendNotification(THREAD_DELTA_NOTIFICATION_METHOD, {
    threadId,
    deltas: withNoTurnFallback(threadId, deltas),
  });
};

const toolCallTracker = createPendingToolCallTracker({
  sendToolCall: (request) => io.send(request as unknown as JsonRpcMessage),
});

/** How long a turn waits for BB to answer an approval prompt before denying. */
const APPROVAL_TIMEOUT_MS = 10 * 60_000;

/** Session-scoped write grants BB handed out for a thread. */
const approvalGrants = new SessionGrantStore();

const pendingApprovals = new Map<string, (result: unknown, error: unknown) => void>();
let approvalRequestSeq = 0;

/**
 * Asks BB for permission through the bridge's inbound `interaction/request`.
 * BB answers with the approval resolution, and a missing or late answer is
 * read as a refusal: an unanswered prompt must never greenlight a write.
 */
function requestApprovalFromBb(args: {
  threadId: string;
  providerThreadId: string;
  reason: string;
  itemId: string;
  path?: string;
  command?: string;
}): Promise<ApprovalAnswer> {
  const payload =
    args.command === undefined
      ? {
          kind: "approval",
          availableDecisions: ["allow_once", "allow_for_session", "deny"],
          reason: args.reason,
          subject: {
            kind: "file_change",
            itemId: args.itemId,
            sessionGrant: null,
            writeScope: args.path ?? null,
          },
        }
      : {
          kind: "approval",
          availableDecisions: ["allow_once", "allow_for_session", "deny"],
          reason: args.reason,
          subject: {
            kind: "command",
            itemId: args.itemId,
            command: args.command,
            cwd: null,
            actions: [{ type: "unknown", command: args.command }],
            sessionGrant: null,
          },
        };
  const id = `interaction_${++approvalRequestSeq}`;

  return new Promise<ApprovalAnswer>((resolve) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(id);
      logWarn(`approval ${id} timed out on ${args.threadId}; denying the write`);
      resolve({ decision: "deny", writeRoots: [] });
    }, APPROVAL_TIMEOUT_MS);
    timer.unref?.();
    pendingApprovals.set(id, (result, error) => {
      clearTimeout(timer);
      pendingApprovals.delete(id);
      const answer = readApprovalResolution(result);
      // Approvals are rare, and a silent `deny` is indistinguishable from a
      // malformed request in the transcript, so the outcome is always logged.
      logWarn(
        `approval ${id} on ${args.threadId}: decision=${answer.decision}` +
          (error === null || error === undefined ? "" : ` error=${describeError(error)}`),
      );
      resolve(
        error === null || error === undefined
          ? answer
          : { ...answer, decision: "deny", failure: describeError(error) },
      );
    });
    io.send({
      jsonrpc: "2.0",
      id,
      method: BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest,
      params: {
        threadId: args.threadId,
        providerThreadId: args.providerThreadId,
        // Required by BB's params schema, and an omitted key fails the parse:
        // items carry no turn id on this bridge, so the scope is left to BB.
        turnId: null,
        payload,
      },
    } as unknown as JsonRpcMessage);
  });
}

let bridgeDataDir: string = process.cwd();
let sessionStore: ThreadSessionStore | null = null;
/** Records from a previous host are closed once, on the first initialize. */
let reconciledBackgroundTasks = false;
/** Pruning is a startup chore; once per process is enough. */
let prunedSessionFiles = false;
let accountStateStore: AccountStateStore | null = null;
const liveSessions = new Map<string, LiveThreadSession>();
/** In-flight turns, so shutdown can wait for their final save. */
const runningTurns = new Set<Promise<void>>();

function getStore(): ThreadSessionStore {
  sessionStore ??= new ThreadSessionStore(bridgeDataDir);
  return sessionStore;
}

/**
 * One shared runtime store for the bridge and the host RPC handlers. Separate
 * instances each hold their own cached snapshot, so their read-modify-write
 * cycles clobber each other (a cooldown written by the agent would vanish when
 * a handler saved its older view).
 */
function getAccountStore(): AccountStateStore {
  accountStateStore ??= new AccountStateStore(resolveSharedStateFile(bridgeDataDir));
  return accountStateStore;
}

function storeForDataDir(dataDir: string): AccountStateStore {
  if (resolveSharedStateFile(dataDir) === resolveSharedStateFile(bridgeDataDir)) {
    return getAccountStore();
  }
  return new AccountStateStore(resolveSharedStateFile(dataDir));
}

function defaultTotalUsage() {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
  };
}

async function resolveMaintenanceAccountContext(
  params: { envVars?: Record<string, string>; providerOptions?: unknown },
  opts?: { maxAgeMs?: number },
) {
  const rawOpts = params.providerOptions as Record<string, unknown> | undefined;
  const baseURL =
    typeof rawOpts?.baseURL === "string" && rawOpts.baseURL.trim()
      ? rawOpts.baseURL.trim()
      : DEFAULT_BASE_URL;
  const http1 = typeof rawOpts?.http1 === "boolean" ? rawOpts.http1 : true;
  const pool = resolveCommandCodeAccountPool({
    envVars: params.envVars,
    fallbackAccounts: getSyncedAccounts(),
  });
  const acctStore = getAccountStore();
  await ensureAccountPlans({
    accounts: pool.accounts,
    accountStore: acctStore,
    baseURL,
    http1,
    maxAgeMs: opts?.maxAgeMs,
  });
  const now = Date.now();
  const readyAccounts = pool.accounts.filter(
    (acc) => acctStore.getSummary(acc, now).status === "ready",
  );
  const activeFp = acctStore.getActiveFingerprint();
  const activeAcc =
    pool.accounts.find((acc) => acc.fingerprint === activeFp) ??
    readyAccounts[0] ??
    pool.accounts[0] ??
    null;
  const activePlan = activeAcc ? acctStore.getPlanInfo(activeAcc.fingerprint) : undefined;
  const detectedPlans = pool.accounts
    .map((acc) => acctStore.getPlanInfo(acc.fingerprint)?.planLabel)
    .filter((lbl): lbl is string => Boolean(lbl));
  const uniquePlans = Array.from(new Set(detectedPlans));
  return {
    baseURL,
    http1,
    pool,
    acctStore,
    now,
    readyAccounts,
    activeAcc,
    activePlan,
    uniquePlans,
  };
}

function sendZodError(id: string | number, method: string, error: z.ZodError) {
  io.sendError(
    id,
    BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
    `Invalid params for "${method}": ${error.issues.map((i) => i.message).join("; ")}`,
  );
}

/**
 * Start one turn and, once it unwinds, answer any steer that arrived too late to
 * be drained inside it. Without the follow-up such a message was accepted and
 * then sat in the queue until the user happened to send something else.
 */
function launchTurn(
  session: LiveThreadSession,
  input: PromptInput[],
  options: LiveThreadSession["options"],
  request: { id: string | number; clientRequestId?: string },
): void {
  session.running = true;
  session.activeTurnRequestId = request.id;
  session.activeTurnClientRequestId = request.clientRequestId;
  if (request.clientRequestId) {
    emitDeltas(session.threadId, [{ kind: "input.accepted", clientRequestId: request.clientRequestId }]);
  }

  const turn = runAgentTurn({
    session,
    input,
    options,
    store: getStore(),
    toolCallTracker,
    emit: emitDeltas,
    approvals: {
      grants: approvalGrants,
      ask: (approval) => requestApprovalFromBb({ ...approval, providerThreadId: session.providerThreadId }),
    },
    accountStore: getAccountStore(),
  })
    .catch((error) => logWarn(`turn failed on ${session.threadId}: ${describeError(error)}`))
    .finally(() => {
      session.activeTurnRequestId = null;
      session.activeTurnClientRequestId = null;
      runningTurns.delete(turn);
      drainQueuedSteers(session);
    });
  runningTurns.add(turn);
}

function drainQueuedSteers(session: LiveThreadSession): void {
  if (session.discarded || session.running) return;
  const next = session.queuedSteers.shift();
  if (next === undefined) return;
  launchTurn(session, next, session.options, { id: `steer_${randomUUID()}` });
}

async function handleRequest(request: { id: string | number; method: string; params?: unknown }) {
  switch (request.method) {
    case BRIDGE_REQUEST_METHODS.initialize: {
      const parsed = initializeParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      io.sendResult(request.id, {
        ok: true,
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        capabilities: {
          sessionRestore: true,
          threadArchive: false,
          threadRename: false,
          threadGoalClear: false,
          fork: PROVIDER_FORK_CAPABILITY,
          approvalEnforcedBy: "runtime",
          permissionModes: [...PROVIDER_PERMISSION_MODES],
          grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
          steerMode: "queue",
          skills: { configure: true },
          commands: { list: false },
        },
      });
      // A record left by a host that is gone cannot still be running: close it
      // as interrupted now that bb is listening, so no background item stays
      // "running" in a thread forever.
      if (!reconciledBackgroundTasks) {
        reconciledBackgroundTasks = true;
        const closed = reconcileOnStart(emitDeltas);
        if (closed > 0) logWarn(`closed ${closed} background task(s) left over from a previous host`);
      }
      return;
    }

    case BRIDGE_REQUEST_METHODS.modelList: {
      const parsed = modelListParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const rawOpts = (parsed.data as Record<string, unknown>).providerOptions as
        | Record<string, unknown>
        | undefined;
      const baseURL =
        typeof rawOpts?.baseURL === "string" && rawOpts.baseURL.trim()
          ? rawOpts.baseURL.trim()
          : DEFAULT_BASE_URL;
      const http1 = typeof rawOpts?.http1 === "boolean" ? rawOpts.http1 : true;
      const pool = resolveCommandCodeAccountPool({
        envVars: parsed.data.envVars,
        fallbackAccounts: getSyncedAccounts(),
      });
      const plans = await ensureAccountPlans({
        accounts: pool.accounts,
        accountStore: getAccountStore(),
        baseURL,
        http1,
      });
      const models = withSelectedModel(
        toAvailableModels(await listAccessibleModels({ baseURL, accountPlans: plans })),
        parsed.data.selectedModel,
      );
      io.sendResult(request.id, { models, selectedOnlyModels: [] });
      return;
    }

    case BRIDGE_REQUEST_METHODS.providerHealth: {
      const parsed = providerMaintenanceParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const { pool, acctStore, now, activeAcc, activePlan, uniquePlans } =
        await resolveMaintenanceAccountContext(parsed.data);

      // The status line is worded in src/account-presentation.ts, so the
      // settings list and this line cannot describe the same pool differently.
      const statusMessage = describePoolStatus({
        accounts: pool.accounts.map((account) => {
          const summary = acctStore.getSummary(account, now);
          return {
            label: account.label,
            source: account.source,
            status: summary.status,
            cooldownUntil: summary.cooldownUntil,
            cooldownReason: summary.cooldownReason,
          };
        }),
        activeLabel: activeAcc?.label ?? null,
        activePlanLabel: activePlan?.planLabel ?? null,
        activeSource: activeAcc?.source ?? null,
        nowMs: now,
        planLabels: uniquePlans,
      });

      io.sendResult(request.id, {
        supported: true,
        health: {
          status: pool.accounts.length > 0 ? "ready" : "unauthenticated",
          statusMessage,
          accountEmail: activePlan?.accountEmail ?? activeAcc?.label ?? null,
          planLabel: activePlan?.planLabel ?? uniquePlans[0] ?? null,
          installedVersion: `direct-${CC_VERSION}`,
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          loginCommand: "cmd login",
        },
      });
      return;
    }

    case BRIDGE_REQUEST_METHODS.providerUsage: {
      const parsed = providerMaintenanceParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const { baseURL, http1, pool, acctStore, activeAcc, activePlan } =
        await resolveMaintenanceAccountContext(parsed.data, { maxAgeMs: 15_000 });
      let finalPlan = activePlan;
      let unauthorized = false;
      if (pool.accounts.length > 0 && !finalPlan && activeAcc) {
        const probe = await detectAccountPlan({
          fingerprint: activeAcc.fingerprint,
          apiKey: activeAcc.apiKey,
          baseURL,
          http1,
        }).catch(() => ({ plan: null, unauthorized: false }));
        if (probe.plan) {
          acctStore.setPlanInfo(probe.plan);
          finalPlan = probe.plan;
        } else if (probe.unauthorized) {
          unauthorized = true;
        }
      }
      io.sendResult(
        request.id,
        formatUsageResult({
          accountCount: pool.accounts.length,
          activeLabel: activeAcc?.label ?? null,
          activePlan: finalPlan,
          unauthorized,
        }),
      );
      return;
    }

    case BRIDGE_REQUEST_METHODS.threadStart: {
      const parsed = threadStartParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const p = parsed.data;
      const providerThreadId = `ccapi_${randomUUID().replace(/-/g, "")}`;
      // BB reaching `thread/start` again for a live thread means it reset the
      // context (`/clear`). The previous session is unreachable from the thread
      // from then on, so leaving its file for the TTL prune is just disk churn.
      const orphan = orphanedSessionOnRestart(liveSessions.get(p.threadId), providerThreadId);
      if (orphan !== null) {
        getStore().remove(orphan);
        approvalGrants.clear(p.threadId);
      }
      const session: LiveThreadSession = {
        threadId: p.threadId,
        providerThreadId,
        cwd: p.cwd,
        options: p.options,
        instructionMode: p.instructionMode,
        dynamicTools: [...(p.dynamicTools ?? [])],
        disallowedTools: new Set(p.disallowedTools ?? []),
        messages: [],
        totalUsage: defaultTotalUsage(),
        activeAbort: null,
        running: false,
        queuedSteers: [],
        discarded: false,
      };
      liveSessions.set(p.threadId, session);
      getStore().save({
        providerThreadId,
        cwd: p.cwd,
        model: p.options.model,
        reasoningLevel: p.options.reasoningLevel,
        messages: [],
        totalUsage: session.totalUsage,
      });
      io.sendResult(request.id, { providerThreadId, sessionRestorable: false });
      emitDeltas(p.threadId, buildThreadIdentityDeltas(providerThreadId));
      return;
    }

    case BRIDGE_REQUEST_METHODS.threadResume: {
      const parsed = threadResumeParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const p = parsed.data;
      const stored = getStore().load(p.providerThreadId);
      if (!isStoredThreadRestorable(stored)) {
        const msg = `Thread ${p.providerThreadId} has no stored session.`;
        io.sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.SESSION_NOT_RESTORABLE,
          msg,
          { recovery: { kind: "sessionArchived", message: msg, retryable: false } } satisfies BridgeErrorData,
        );
        return;
      }
      const session: LiveThreadSession = {
        threadId: p.threadId,
        providerThreadId: p.providerThreadId,
        cwd: p.cwd || stored.cwd || process.cwd(),
        options: p.options,
        instructionMode: p.instructionMode,
        dynamicTools: [...(p.dynamicTools ?? [])],
        disallowedTools: new Set(p.disallowedTools ?? []),
        messages: [...stored.messages],
        totalUsage: stored.totalUsage ?? defaultTotalUsage(),
        activeAbort: null,
        running: false,
        queuedSteers: [],
        discarded: false,
      };
      liveSessions.set(p.threadId, session);
      io.sendResult(request.id, {
        providerThreadId: p.providerThreadId,
        sessionRestorable: true,
      });
      // This thread has a fresh host: whatever its records say was running is
      // stale for it, so report it as interrupted instead of leaving it open.
      const closed = reconcileOnStart(emitDeltas, p.threadId);
      if (closed > 0) logWarn(`closed ${closed} background task(s) on resume of ${p.threadId}`);
      return;
    }

    case BRIDGE_REQUEST_METHODS.threadFork: {
      const parsed = threadForkParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const p = parsed.data;
      const checkpointId = p.sourceProviderCheckpointId;
      const sourceProviderThreadId =
        p.sourceProviderThreadId ??
        (checkpointId === undefined
          ? undefined
          : parseProviderCheckpointId(checkpointId)?.providerThreadId);
      if (sourceProviderThreadId === undefined) {
        io.sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.FORK_CHECKPOINT_UNSUPPORTED,
          `Checkpoint ${checkpointId} is not a commandcode-api checkpoint.`,
        );
        return;
      }
      const sourceLive = Array.from(liveSessions.values()).find(
        (s) => s.providerThreadId === sourceProviderThreadId,
      );
      const sourceStored = sourceLive ?? getStore().load(sourceProviderThreadId);
      if (!sourceStored || sourceStored.messages.length === 0) {
        const msg = `Cannot fork: thread ${sourceProviderThreadId} has no stored session.`;
        io.sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.SESSION_NOT_RESTORABLE,
          msg,
          { recovery: { kind: "sessionArchived", message: msg, retryable: false } } satisfies BridgeErrorData,
        );
        return;
      }
      let forkMessages = sourceStored.messages;
      if (checkpointId !== undefined) {
        const sliced = resolveCheckpointSlice({
          sourceProviderThreadId,
          messages: sourceStored.messages,
          checkpointId,
        });
        if (!sliced.ok) {
          io.sendError(
            request.id,
            BRIDGE_JSON_RPC_ERRORS.FORK_CHECKPOINT_UNSUPPORTED,
            `Checkpoint ${checkpointId} cannot be forked: ${sliced.reason}.`,
          );
          return;
        }
        // A checkpoint can land on an assistant message whose tool-calls never
        // got results (an interrupted turn, or a store written before the turn
        // repaired them); the fork must not inherit that dangling call.
        forkMessages = trimTrailingDanglingToolCalls(sliced.messages);
      }
      const providerThreadId = `ccapi_${randomUUID().replace(/-/g, "")}`;
      const clonedMessages = structuredClone(forkMessages);
      const clonedUsage = { ...sourceStored.totalUsage };
      const session: LiveThreadSession = {
        threadId: p.threadId,
        providerThreadId,
        cwd: p.cwd,
        options: p.options,
        instructionMode: p.instructionMode,
        dynamicTools: [...(p.dynamicTools ?? [])],
        disallowedTools: new Set(p.disallowedTools ?? []),
        messages: clonedMessages,
        totalUsage: clonedUsage,
        activeAbort: null,
        running: false,
        queuedSteers: [],
        discarded: false,
      };
      liveSessions.set(p.threadId, session);
      getStore().save({
        providerThreadId,
        cwd: p.cwd,
        model: p.options.model,
        reasoningLevel: p.options.reasoningLevel,
        messages: clonedMessages,
        totalUsage: clonedUsage,
      });
      io.sendResult(request.id, { providerThreadId, sessionRestorable: clonedMessages.length > 0 });
      emitDeltas(p.threadId, buildThreadIdentityDeltas(providerThreadId));
      return;
    }

    case BRIDGE_REQUEST_METHODS.turnStart: {
      const parsed = turnStartParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const p = parsed.data;
      let session = liveSessions.get(p.threadId);
      if (!session) {
        const stored = getStore().load(p.providerThreadId);
        session = {
          threadId: p.threadId,
          providerThreadId: p.providerThreadId,
          cwd: stored?.cwd ?? process.cwd(),
          options: p.options,
          instructionMode: "append",
          dynamicTools: [],
          disallowedTools: new Set(),
          messages: stored ? [...stored.messages] : [],
          totalUsage: stored?.totalUsage ?? defaultTotalUsage(),
          activeAbort: null,
          running: false,
          queuedSteers: [],
          discarded: false,
        };
        liveSessions.set(p.threadId, session);
      }
      if (session.running) {
        // A message typed while the agent works arrives as `turn/start`, not
        // `turn/steer`. The provider advertises steerMode "queue", so queue it:
        // rejecting it made BB show a thread error and retry the message as an
        // agent-only turn after the current one finished.
        session.queuedSteers.push(p.input);
        emitDeltas(p.threadId, [{ kind: "input.accepted", clientRequestId: p.clientRequestId }]);
        io.sendResult(request.id, { threadId: p.threadId });
        return;
      }

      io.sendResult(request.id, { threadId: p.threadId });
      launchTurn(session, p.input, p.options as LiveThreadSession["options"], {
        id: request.id,
        clientRequestId: p.clientRequestId,
      });
      return;
    }

    case BRIDGE_REQUEST_METHODS.turnSteer: {
      const parsed = turnSteerParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const p = parsed.data;
      const session = liveSessions.get(p.threadId);
      if (!session || !session.running) {
        const msg = "No active turn to steer.";
        const data: BridgeErrorData = {
          recovery: { kind: "staleTurn", message: msg, retryable: false },
        };
        io.sendError(request.id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, msg, data);
        return;
      }
      // A steer can arrive for a turn BB already saw end: the id it names is
      // no longer the running turn, so queueing it would feed the next turn.
      const expectedTurnId = typeof p.expectedTurnId === "string" ? p.expectedTurnId : "";
      const activeTurnClientRequestId = session.activeTurnClientRequestId;
      if (
        expectedTurnId.length > 0 &&
        typeof activeTurnClientRequestId === "string" &&
        activeTurnClientRequestId.length > 0 &&
        expectedTurnId !== activeTurnClientRequestId
      ) {
        const msg = "That turn already ended.";
        const data: BridgeErrorData = {
          recovery: { kind: "staleTurn", message: msg, retryable: false },
        };
        io.sendError(request.id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, msg, data);
        return;
      }
      session.queuedSteers.push(p.input);
      emitDeltas(p.threadId, [{ kind: "input.accepted", clientRequestId: p.clientRequestId }]);
      io.sendResult(request.id, { threadId: p.threadId });
      return;
    }

    case BRIDGE_REQUEST_METHODS.threadStop: {
      const parsed = threadStopParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const session = liveSessions.get(parsed.data.threadId);
      if (session) {
        session.activeAbort?.abort();
        toolCallTracker.resolvePendingToolCalls(session, "Turn stopped");
        if (parsed.data.intent === "release") {
          // Releasing drops the live session, but the history stays on disk and
          // an unwinding turn must still be allowed to flush it.
          liveSessions.delete(parsed.data.threadId);
        }
      }
      io.sendResult(request.id, { ok: true });
      return;
    }

    case BRIDGE_REQUEST_METHODS.threadBackgroundTaskStop: {
      const parsed = threadBackgroundTaskStopParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      // `familyId` is the id this provider put on the item, which is the task id.
      // A task this host no longer runs is not an error: BB may ask after a
      // restart, and "nothing to stop" is the honest answer.
      const stopped = await stopBackgroundTask(parsed.data.threadId, parsed.data.familyId);
      io.sendResult(request.id, { ok: stopped });
      return;
    }

    case BRIDGE_REQUEST_METHODS.threadDiscard: {
      const parsed = threadDiscardParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      const session = liveSessions.get(parsed.data.threadId);
      if (session) {
        session.discarded = true;
        session.activeAbort?.abort();
      }
      liveSessions.delete(parsed.data.threadId);
      getStore().remove(parsed.data.providerThreadId);
      io.sendResult(request.id, { ok: true });
      return;
    }

    case BRIDGE_REQUEST_METHODS.skillsConfigure: {
      const parsed = skillsConfigureParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) return sendZodError(request.id, request.method, parsed.error);
      skillRegistry.setRoots(parsed.data.roots ?? []);
      io.sendResult(request.id, { ok: true, skills: skillRegistry.count() });
      return;
    }

    default:
      io.sendError(
        request.id,
        BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
        `Unknown method "${request.method}"`,
      );
  }
}

const handleLine = createBridgeLineHandler({
  handleParsedMessage: (parsed: unknown) => {
    const resp: BridgeJsonRpcResponse | null = decodeBridgeJsonRpcResponse(parsed);
    if (resp && toolCallTracker.handleToolCallResponse(resp)) {
      return;
    }
    if (resp) {
      const settle = pendingApprovals.get(String(resp.id));
      if (settle !== undefined) {
        settle("result" in resp ? resp.result : null, "error" in resp ? resp.error : null);
        return;
      }
    }
    const req = requestEnvelopeSchema.safeParse(parsed);
    if (!req.success) {
      const notification = notificationEnvelopeSchema.safeParse(parsed);
      if (notification.success) handleInboundNotification(notification.data);
      return;
    }
    runBridgeRequest({
      request: req.data,
      handleRequest,
      sendError: io.sendError,
    });
  },
});

function shutdownAll() {
  for (const session of liveSessions.values()) {
    session.activeAbort?.abort();
  }

  // An interrupted turn still has to reach its `finally` and flush the
  // conversation to disk, so wait for it (with a hard bound) before exiting.
  const exit = () => {
    liveSessions.clear();
    process.exit(0);
  };
  const pending = [...runningTurns.values()];
  if (pending.length === 0) {
    exit();
    return;
  }
  const deadline = new Promise<void>((resolve) => setTimeout(resolve, 3_000));
  void Promise.race([Promise.allSettled(pending), deadline]).then(exit);
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  start: (ctx) => {
    bridgeDataDir = ctx.dataDir;
    setPushedAccountsDir(ctx.dataDir);
    sessionStore = new ThreadSessionStore(ctx.dataDir);
    if (!prunedSessionFiles) {
      prunedSessionFiles = true;
      const removed = sessionStore.pruneSessions();
      if (removed > 0) logWarn(`pruned ${removed} orphaned thread session file(s)`);
    }
    accountStateStore = new AccountStateStore(resolveSharedStateFile(ctx.dataDir));
    // Background tasks report into the thread through this one emit function.
    initBackground({ emit: emitDeltas, dataDir: ctx.dataDir });
  },
  handleLine,
  onClose: shutdownAll,
  onSigterm: shutdownAll,
  onSigint: shutdownAll,
});

export default experimental_defineHostEntry({
  contract: hostRpcContract,
  handlers: {
    get_host_status: async (input, context) => {
      const store = storeForDataDir(context.experimental_paths.dataDir);
      const localAuth = readLocalAuthMetadata();
      if (!input.skipNetwork && localAuth.present && localAuth.fingerprint) {
        const cached = store.getPlanInfo(localAuth.fingerprint);
        if (input.refreshPlans || !isPlanCacheFresh(cached)) {
          const localKey = readLocalAuthKey().apiKey;
          if (localKey) {
            const detected = await detectAccountPlan({
              fingerprint: localAuth.fingerprint,
              apiKey: localKey,
              baseURL: input.baseURL || DEFAULT_BASE_URL,
            }).catch(() => ({ plan: null, unauthorized: false }));
            if (detected.plan) {
              store.setPlanInfo(detected.plan);
            }
          }
        }
      }
      return {
        localAuth,
        activeFingerprint: store.getActiveFingerprint(),
        updatedAt: store.getUpdatedAt(),
        entries: { ...store.getAllEntries() },
        plans: { ...store.getAllPlans() },
      };
    },
    reset_cooldowns: async (input, context) => {
      const store = storeForDataDir(context.experimental_paths.dataDir);
      store.resetCooldowns(input.fingerprint);
      return { ok: true };
    },
    /**
     * The shared list, as the server last pushed it. BB gives a provider process
     * its contributed env once, at start: a machine that was already running
     * when a key was added would otherwise keep resolving an empty pool.
     */
    sync_pool: async (input, context) => {
      writePushedAccounts(context.experimental_paths.dataDir, input.accounts);
      logWarn(
        `pushed ${input.accounts.length} account(s) to ${pushedAccountsFile(context.experimental_paths.dataDir)}`,
      );
      return { ok: true };
    },
    /**
     * This machine's own `cmd login` file, as the server needs it to copy the
     * key into the shared list. A machine without the file answers two nulls:
     * "no login here" is an answer, not a failure.
     */
    read_local_auth: async () => readLocalAuthKey(),
    test_account: async (input, context) => {
      const key = input.apiKey?.trim() || (input.useLocalAuth ? readLocalAuthKey().apiKey : null);
      if (!key) {
        return {
          ok: false,
          status: "unauthorized" as const,
          message: "No API key provided or found in local auth.json.",
          fingerprint: null,
          plan: null,
        };
      }
      const fp = fingerprintKey(key);
      const baseURL = input.baseURL || DEFAULT_BASE_URL;
      const http1 = input.http1 ?? true;
      const [res, planOutcome] = await Promise.all([
        probeGatewayApiKey({ apiKey: key, baseURL, http1 }),
        detectAccountPlan({ fingerprint: fp, apiKey: key, baseURL, http1 }).catch(() => ({
          plan: null,
          unauthorized: false,
        })),
      ]);
      const store = storeForDataDir(context.experimental_paths.dataDir);
      if (planOutcome.plan) {
        store.setPlanInfo(planOutcome.plan);
      }
      if (res.ok) {
        store.markSuccess(fp);
      } else {
        const category =
          res.status === "unauthorized"
            ? "unauthorized"
            : res.status === "exhausted"
              ? "budget-exceeded"
              : res.status === "rate-limit"
                ? "rate-limit"
                : "unknown";
        if (category !== "unknown") {
          store.markFailure(fp, { category, message: res.message });
        }
      }
      const planLabelNote = planOutcome.plan?.planLabel ? ` (Plan: ${planOutcome.plan.planLabel})` : "";
      return {
        ok: res.ok,
        status: res.status,
        message: res.ok ? `${res.message}${planLabelNote}` : res.message,
        fingerprint: fp,
        plan: planOutcome.plan,
      };
    },
  },
});
