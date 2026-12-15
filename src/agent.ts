import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  BridgeExecutionOptions,
  DeltaItemShape,
  DynamicTool,
  PromptInput,
  ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import { mimeTypeFromExtension } from "@get-bb/plugin-sdk/provider-bridge";
import {
  AccountStateStore,
  ensureAccountPlans,
  maskApiKey,
  selectCandidatesWithWait,
  type AccountCandidate,
  type AccountStrategy,
} from "./account-state.js";
import { resolveCommandCodeAccountPool } from "./auth.js";
import { getSyncedAccounts, describePushedAccountsFile } from "./pool-cache.js";
import {
  resolveEscalationPolicy,
  type ApprovalAnswer,
  type SessionGrantStore,
} from "./approvals.js";
import { buildProviderCheckpointId } from "./checkpoints.js";
import { buildRateLimitDelta } from "./rate-limits.js";
import { DEFAULT_BASE_URL, DEFAULT_MAX_TURNS } from "./constants.js";
import {
  GatewayError,
  isAccountSwitchableCategory,
  sanitizeToolCallId,
  streamGatewayGenerate,
  type GatewayContentBlock,
  type GatewayMessage,
  type GatewayUsage,
} from "./gateway.js";
import {
  listAccessibleModels,
  pickBestVisionModel,
  resolveModelInfo,
  type DiscoveredModel,
} from "./models.js";
import { compactHistory } from "./history.js";
import { completeGatewayText } from "./gateway.js";
import { compactWithSummary } from "./summarize.js";
import { describeError, logWarn } from "./log.js";
import { skillRegistry } from "./skills.js";
import type { StoredThreadState, ThreadSessionStore } from "./session-store.js";
import {
  buildToolDefinitions,
  executeToolCall,
  isReadOnlyToolName,
  resolveAutoBackgroundMs,
  type PendingToolCallTracker,
  type ToolExecutionOutcome,
  type ToolRunContext,
} from "./tools.js";
import { appendUnansweredToolResults, repairDanglingToolCalls } from "./tool-repair.js";
import { drainSettledNotes } from "./background.js";
import {
  describeImageWithVisionModel,
  inferImageMimeType,
  MAX_VISION_IMAGE_BYTES,
} from "./vision.js";

const BASE_SYSTEM_PROMPT = [
  "You are a fast, precise software engineering agent running directly inside BB.",
  "Use the provided tools (read_file, write_file, edit_file, grep, glob, bash) to inspect codebases and implement verified changes.",
  "Prefer grep/glob and ranged read_file slices over reading huge files completely.",
  "Use edit_file with multiple hunks when updating several blocks in one file.",
  "Before you say a change is done, run the check that would catch it being wrong (tests, build, type check, or the program itself) and read the result.",
  "When no check exists or it cannot run, say which part is unverified instead of implying it works.",
  "Only report file paths, symbols, behaviors, and test outputs directly observed from tool results.",
].join("\n");

/** Short stable fingerprint, for telling one request prefix from another. */
function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/**
 * Tell the model where it is, in the first user message rather than the system
 * prompt. The system prompt feeds the provider's prefix cache; the working
 * directory changes with every worktree, so a line there would cost the whole
 * cached prefix on the first step of each new directory.
 */
export function announceWorkspace(message: GatewayMessage, cwd: string): void {
  if (message.role !== "user") return;
  const line = `Workspace root: ${cwd}`;
  if (typeof message.content === "string") {
    message.content = `${line}\n\n${message.content}`;
    return;
  }
  if (!Array.isArray(message.content)) return;
  const parts = message.content as Array<
    { type: "text"; text: string } | { type: "image"; image: string; mimeType: string }
  >;
  const first = parts[0];
  if (first && first.type === "text") first.text = `${line}\n\n${first.text}`;
  else parts.unshift({ type: "text", text: line });
}

/**
 * One line per turn with the numbers the harness benchmarks score: how many
 * model steps it took and how many tokens they cost. Nothing here is
 * user-visible; it exists so runs can be compared instead of guessed at.
 */
function logTurnSummary(
  session: LiveThreadSession,
  status: string,
  start: StoredThreadState["totalUsage"],
  steps: number,
): void {
  const usage = session.totalUsage;
  logWarn(
    [
      "turn-summary",
      `thread=${session.threadId}`,
      `status=${status}`,
      `steps=${steps}`,
      `input=${usage.inputTokens - start.inputTokens}`,
      `cached=${usage.cachedInputTokens - start.cachedInputTokens}`,
      `output=${usage.outputTokens - start.outputTokens}`,
      `reasoning=${usage.reasoningOutputTokens - start.reasoningOutputTokens}`,
    ].join(" "),
  );
}

/**
 * Turn options as this provider reads them: the bridge schema plus the wider
 * permission scope BB sends when a host allows edits outside the workspace.
 * Distributive, because the bridge schema is a union keyed on permissionMode.
 */
type WithWidePermissionScope<T> = T extends unknown
  ? Omit<T, "permissionScope"> & { permissionScope?: string }
  : never;
export type TurnOptions = WithWidePermissionScope<BridgeExecutionOptions>;

export interface LiveThreadSession {
  threadId: string;
  providerThreadId: string;
  cwd: string;
  options: TurnOptions;
  /** How BB's instructions combine with this provider's own base prompt. */
  instructionMode?: "append" | "replace";
  dynamicTools: DynamicTool[];
  disallowedTools: Set<string>;
  messages: GatewayMessage[];
  totalUsage: StoredThreadState["totalUsage"];
  activeAbort: AbortController | null;
  running: boolean;
  queuedSteers: PromptInput[][];
  /** Set by `thread/discard`; a turn still unwinding must not resurrect the history. */
  discarded: boolean;
  /** Bridge request id of the in-flight turn, so a cancel can target it. */
  activeTurnRequestId?: string | number | null;
  /** BB's own id for the in-flight turn; `turn/steer` checks it still matches. */
  activeTurnClientRequestId?: string | null;
}

export type EmitDeltasFn = (threadId: string, deltas: ThreadDelta[]) => void;

function readProviderOptString(opts: Record<string, unknown> | undefined, key: string): string | undefined {
  const v = opts?.[key];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function readProviderOptBool(opts: Record<string, unknown> | undefined, key: string, fallback: boolean): boolean {
  const v = opts?.[key];
  return typeof v === "boolean" ? v : fallback;
}

function readProviderOptNumber(opts: Record<string, unknown> | undefined, key: string, fallback: number): number {
  const v = opts?.[key];
  return typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback;
}

/**
 * Unlike `readProviderOptNumber`, keeps 0 and negative values: `autoBackgroundMs: 0`
 * is how a thread turns the bash promotion off.
 */
function readProviderOptNumberRaw(
  opts: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const v = opts?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Extra writable roots BB appends to the workspace boundary, if any. */
function readProviderOptStrings(opts: Record<string, unknown> | undefined, key: string): string[] {
  const v = opts?.[key];
  if (!Array.isArray(v)) return [];
  return v.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

export function buildSystemPrompt(session: LiveThreadSession): string {
  const extra = session.options.instructions?.trim();
  const planNote =
    session.options.promptMode === "plan"
      ? "\n\n[Plan mode] Analyze and propose a clear plan before modifying files unless explicitly asked to execute."
      : "";

  // `replace` means BB's instructions stand in for this provider's own base
  // prompt. With no instructions to replace it with, the base stays.
  const replaceBase = session.instructionMode === "replace" && extra !== undefined;
  const head = `${replaceBase ? "" : BASE_SYSTEM_PROMPT}${planNote}`;
  const parts = [head];
  if (extra) parts.push(extra);

  const skills = skillRegistry.renderPromptSection();
  if (skills) parts.push(skills);

  // No working directory here: the provider caches the request prefix, and a
  // path that changes with every worktree would invalidate the base prompt and
  // the tool schemas behind it. The workspace is announced in the first user
  // message instead, where a change costs only the tail.

  return parts.join("\n\n");
}

/** A pasted image URL is downloaded, not described; 5 MiB is the cap. */
const MAX_IMAGE_URL_BYTES = 5 * 1024 * 1024;
const IMAGE_URL_TIMEOUT_MS = 15_000;

/**
 * BB hands over a URL when an image is pasted from the web. The bytes are shared
 * by both consumers: an image-capable model gets the picture itself, a text-only
 * model gets a description of it. Any failure (offline, an HTML page, an
 * oversized body) yields null so the caller can fall back to a text placeholder
 * instead of failing the turn.
 */
async function downloadImageUrl(url: string): Promise<{ bytes: Buffer; mimeType: string } | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_URL_TIMEOUT_MS) });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type") ?? "";
    const mimeType = contentType.split(";")[0]!.trim().toLowerCase();
    if (!mimeType.startsWith("image/")) return null;
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_IMAGE_URL_BYTES) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > MAX_IMAGE_URL_BYTES) return null;
    return { bytes, mimeType };
  } catch {
    return null;
  }
}

async function fetchImageUrlPart(
  url: string,
): Promise<{ type: "image"; image: string; mimeType: string } | null> {
  const downloaded = await downloadImageUrl(url);
  if (!downloaded) return null;
  return {
    type: "image",
    image: `data:${downloaded.mimeType};base64,${downloaded.bytes.toString("base64")}`,
    mimeType: downloaded.mimeType,
  };
}

export async function promptInputToGatewayUserMessageAsync(
  input: readonly PromptInput[],
  imageCapable: boolean,
): Promise<GatewayMessage> {
  const parts: Array<{ type: "text"; text: string } | { type: "image"; image: string; mimeType: string }> = [];

  for (const item of input) {
    if (item.type === "text") {
      if (item.text.length > 0) parts.push({ type: "text", text: item.text });
    } else if (item.type === "localFile") {
      parts.push({ type: "text", text: `\n[attached file: ${item.path}]` });
    } else if (item.type === "localImage") {
      if (imageCapable) {
        try {
          const bytes = readFileSync(item.path);
          const mimeType = mimeTypeFromExtension(item.path) || "image/png";
          parts.push({
            type: "image",
            image: `data:${mimeType};base64,${bytes.toString("base64")}`,
            mimeType,
          });
          continue;
        } catch {
          // Fall back to path reference if file unreadable.
        }
      }
      parts.push({ type: "text", text: `\n[image path: ${item.path}]` });
    } else if (item.type === "image") {
      const fetched = imageCapable ? await fetchImageUrlPart(item.url) : null;
      parts.push(fetched ?? { type: "text", text: `\n[image url: ${item.url}]` });
    }
  }

  if (parts.length === 0) {
    return { role: "user", content: "" };
  }
  if (parts.every((p) => p.type === "text")) {
    return { role: "user", content: parts.map((p) => p.text).join("\n") };
  }
  return { role: "user", content: parts };
}

function addUsage(
  total: StoredThreadState["totalUsage"],
  step: GatewayUsage,
): StoredThreadState["totalUsage"] {
  total.inputTokens += step.inputTokens;
  total.cachedInputTokens += step.cacheReadTokens;
  total.outputTokens += step.outputTokens;
  total.reasoningOutputTokens += step.reasoningTokens;
  total.totalTokens += step.inputTokens + step.cacheReadTokens + step.outputTokens;
  return total;
}

function readAccountStrategy(
  opts: Record<string, unknown> | undefined,
  envVars: Record<string, string | undefined> | undefined,
): AccountStrategy {
  const fromOpt = opts?.accountStrategy;
  if (fromOpt === "round-robin" || fromOpt === "failover") return fromOpt;
  const fromEnv =
    envVars?.COMMANDCODE_ACCOUNT_STRATEGY ?? process.env.COMMANDCODE_ACCOUNT_STRATEGY;
  return fromEnv === "round-robin" ? "round-robin" : "failover";
}

function readVisionModelSetting(
  opts: Record<string, unknown> | undefined,
  envVars: Record<string, string | undefined> | undefined,
): string {
  const fromOpt = opts?.visionModel;
  if (typeof fromOpt === "string" && fromOpt.trim().length > 0) return fromOpt.trim();
  const fromEnv =
    envVars?.COMMANDCODE_VISION_MODEL ?? process.env.COMMANDCODE_VISION_MODEL;
  return fromEnv && fromEnv.trim().length > 0 ? fromEnv.trim() : "same";
}

export async function prepareGatewayUserMessage(args: {
  input: readonly PromptInput[];
  imageCapable: boolean;
  visionModel: DiscoveredModel | null;
  baseURL: string;
  http1: boolean;
  accounts: readonly AccountCandidate[];
  accountStore: AccountStateStore;
  strategy: AccountStrategy;
  signal?: AbortSignal;
}): Promise<GatewayMessage> {
  if (args.imageCapable || !args.visionModel) {
    return await promptInputToGatewayUserMessageAsync(args.input, args.imageCapable);
  }

  const textHints = args.input
    .filter((i): i is Extract<PromptInput, { type: "text" }> => i.type === "text" && i.text.trim().length > 0)
    .map((i) => i.text.trim())
    .join("\n");

  const resolvedParts: PromptInput[] = [];
  for (const item of args.input) {
    if (item.type === "image") {
      // A pasted URL carries the same picture a local file would; a text-only
      // model needs it described rather than referenced.
      const downloaded = await downloadImageUrl(item.url);
      if (!downloaded || downloaded.bytes.length > MAX_VISION_IMAGE_BYTES) {
        resolvedParts.push({ type: "text", text: `\n[image url: ${item.url}]`, mentions: [] });
        continue;
      }
      try {
        const description = await describeImageWithVisionModel({
          bytes: downloaded.bytes,
          mimeType: downloaded.mimeType,
          sourceLabel: item.url,
          userHint: textHints || undefined,
          visionModel: args.visionModel,
          baseURL: args.baseURL,
          http1: args.http1,
          accounts: args.accounts,
          accountStore: args.accountStore,
          strategy: args.strategy,
          signal: args.signal,
        });
        resolvedParts.push({ type: "text", text: `\n${description}`, mentions: [] });
      } catch {
        resolvedParts.push({ type: "text", text: `\n[image url: ${item.url}]`, mentions: [] });
      }
      continue;
    }
    if (item.type !== "localImage") {
      resolvedParts.push(item);
      continue;
    }
    try {
      const bytes = readFileSync(item.path);
      if (bytes.length > MAX_VISION_IMAGE_BYTES) {
        resolvedParts.push({
          type: "text",
          text: `\n[image path: ${item.path} — skipped vision analysis, file exceeds 10 MB]`,
          mentions: [],
        });
        continue;
      }
      const description = await describeImageWithVisionModel({
        bytes,
        mimeType: inferImageMimeType(item.path),
        sourceLabel: item.path,
        userHint: textHints || undefined,
        visionModel: args.visionModel,
        baseURL: args.baseURL,
        http1: args.http1,
        accounts: args.accounts,
        accountStore: args.accountStore,
        strategy: args.strategy,
        signal: args.signal,
      });
      resolvedParts.push({ type: "text", text: `\n${description}`, mentions: [] });
    } catch {
      resolvedParts.push(item);
    }
  }
  return await promptInputToGatewayUserMessageAsync(resolvedParts, false);
}

/**
 * A tool that throws must cost one call, not the whole turn: the model gets an
 * error it can react to instead of the bridge ending the turn as failed.
 */
async function runToolSafely(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolRunContext,
): Promise<ToolExecutionOutcome> {
  try {
    return await executeToolCall(name, input, ctx);
  } catch (error) {
    const message = describeError(error);
    logWarn(`tool ${name} threw: ${message}`);
    return {
      output: `Tool "${name}" failed: ${message}`,
      isError: true,
      readOnly: isReadOnlyToolName(name),
      uiItem: { type: "tool", tool: name, args: input, error: message },
    };
  }
}

export async function runAgentTurn(args: {
  session: LiveThreadSession;
  input: PromptInput[];
  options: TurnOptions;
  store: ThreadSessionStore;
  toolCallTracker: PendingToolCallTracker;
  emit: EmitDeltasFn;
  /**
   * BB's approval channel for this turn. Absent means the provider refuses
   * anything outside the workspace instead of prompting.
   */
  approvals?: {
    ask: (request: {
      threadId: string;
      providerThreadId: string;
      reason: string;
      itemId: string;
      path?: string;
      command?: string;
    }) => Promise<ApprovalAnswer>;
    grants: SessionGrantStore;
  };
  accountStore?: AccountStateStore;
  onAccountSwitch?: (info: { fromLabel: string; toLabel: string; reason: string }) => void;
}): Promise<void> {
  const { session, options, store, toolCallTracker, emit } = args;
  session.options = options;
  const approvals = args.approvals;
  // `ask` only when BB's runtime policy allows a prompt; anything else keeps
  // the old behaviour of refusing writes outside the workspace.
  const approvalPolicy = approvals === undefined ? "deny" : resolveEscalationPolicy(options);

  const abortController = new AbortController();
  session.running = true;
  session.activeAbort = abortController;

  /**
   * Save after every appended exchange instead of once at turn end: a crash or
   * a forced restart must not cost the turn that was already on the wire.
   */
  const persist = () => {
    if (session.discarded) return;
    try {
      store.save({
        providerThreadId: session.providerThreadId,
        cwd: session.cwd,
        model: options.model,
        reasoningLevel: options.reasoningLevel,
        messages: session.messages,
        totalUsage: session.totalUsage,
      });
    } catch (error) {
      logWarn(`failed to persist thread ${session.providerThreadId}: ${describeError(error)}`);
    }
  };

  const pOpts = options.providerOptions;
  const baseURL = readProviderOptString(pOpts, "baseURL") ?? DEFAULT_BASE_URL;
  const http1 = readProviderOptBool(pOpts, "http1", true);
  const maxTurns = readProviderOptNumber(pOpts, "maxTurns", DEFAULT_MAX_TURNS);
  const strategy = readAccountStrategy(pOpts, options.envVars);
  const visionModelSetting = readVisionModelSetting(pOpts, options.envVars);
  const extraWriteRoots = readProviderOptStrings(pOpts, "additionalWorkspaceWriteRoots");
  // Resolved once per turn: env and default only apply when the thread sets nothing.
  const autoBackgroundMs = resolveAutoBackgroundMs(readProviderOptNumberRaw(pOpts, "autoBackgroundMs"));
  const accountStore = args.accountStore ?? new AccountStateStore();
  const pool = resolveCommandCodeAccountPool({
    envVars: options.envVars,
    fallbackAccounts: getSyncedAccounts(),
  });

  const turnStats = { steps: 0, start: { ...session.totalUsage } };

  // Deliberately absent from every delta: BB's delta translator treats a
  // `turn.open` that carries `providerTurnId` as the start of a turn it does
  // not have to track — it emits `turn/started` and returns without assigning
  // its current turn id or draining the accepted-input queue. The items that
  // follow then resolve their scope from that missing id and are dropped, and
  // `turn/input/accepted` is never emitted, which leaves BB unable to resolve
  // the request to a turn (message editing refused). So the id stays on the
  // session for `turn/steer` validation in host.ts and never rides a delta.

  const emitTurnEnd = (status: "completed" | "failed" | "interrupted", errorMsg?: string) => {
    logTurnSummary(session, status, turnStats.start, turnStats.steps);
    emit(session.threadId, [
      { kind: "turn.mainRun", state: "idle" },
      {
        kind: "turn.boundary",
        status,
        claimIfIdle: true,
        ...(errorMsg ? { error: { message: errorMsg } } : {}),
        // Read here, not at turn start: the count has to match the history the
        // turn actually left behind, because that is what a fork slices.
        providerCheckpointId: buildProviderCheckpointId(
          session.providerThreadId,
          session.messages.length,
        ),
      },
    ]);
  };

  if (pool.accounts.length === 0) {
    // Says which of the two sources was empty: the env BB handed this process at
    // start, or the list the server pushed. Without it a report of "no accounts"
    // is impossible to place.
    logWarn(
      `no accounts: env named none, and ${describePushedAccountsFile()} holds none`,
    );
    const msg =
      "No Command Code accounts. Add a key in Settings -> Plugins -> Command Code API, or import this machine's `cmd login`.";
    emit(session.threadId, [
      { kind: "turn.open" },
      {
        kind: "provider.error",
        category: "unauthorized",
        message: msg,
        settlesTurn: true,
      },
    ]);
    emitTurnEnd("failed", msg);
    session.running = false;
    session.activeAbort = null;
    return;
  }

  // Kept across steps so a turn that ends part-way can still close the tool
  // calls it opened: a stored history with a dangling call is rejected on the
  // next turn, and would poison any checkpoint fork taken from it.
  let pendingCalls: Array<{ callId: string; name: string; input: Record<string, unknown> }> = [];
  const answeredIds = new Set<string>();

  /** Append a result for every call this turn never answered, then flush. */
  const repairUnansweredToolCalls = () => {
    const before = session.messages.length;
    appendUnansweredToolResults(session.messages, pendingCalls, answeredIds);
    if (session.messages.length !== before) persist();
  };

  // A history left with an unanswered tool-call (an interrupted turn, a killed
  // provider) makes the gateway reject every later turn, so repair it before
  // the first request of this turn is built.
  const repairedDangling = repairDanglingToolCalls(session.messages);
  if (repairedDangling > 0) {
    logWarn(
      `repaired ${repairedDangling} unanswered tool call(s) in ${session.providerThreadId}`,
    );
    persist();
  }

  // Background tasks that ended since the last turn are news the model would
  // otherwise have to poll for. They ride in as a plain user message (this
  // gateway has no `system` role in the history), right before the new request.
  const finishedBackgroundTask = drainSettledNotes(session.threadId);
  if (finishedBackgroundTask !== null) {
    session.messages.push({ role: "user", content: finishedBackgroundTask });
    persist();
  }

  try {
    const plans = await ensureAccountPlans({
      accounts: pool.accounts,
      accountStore,
      baseURL,
      http1,
    });
    const modelInfo = await resolveModelInfo(options.model, baseURL, plans);
    const accessibleModels = await listAccessibleModels({ baseURL, accountPlans: plans });
    const configuredVisionModel = pickBestVisionModel({
      models: accessibleModels,
      configuredVisionModel: visionModelSetting,
      mainModel: modelInfo,
    });
    const readFileVisionModel = configuredVisionModel;

    emit(session.threadId, [
      { kind: "turn.open" },
      { kind: "turn.mainRun", state: "running" },
    ]);

    const openingMessage = await prepareGatewayUserMessage({
      input: args.input,
      imageCapable: modelInfo.imageInput,
      visionModel: configuredVisionModel,
      baseURL,
      http1,
      accounts: pool.accounts,
      accountStore,
      strategy,
      signal: abortController.signal,
    });
    if (session.messages.length === 0) announceWorkspace(openingMessage, session.cwd);
    session.messages.push(openingMessage);
    persist();

    const tools = buildToolDefinitions(session.dynamicTools, session.disallowedTools, session.cwd);
    const system = buildSystemPrompt(session);

    let stepCount = 0;
    while (stepCount < maxTurns) {
      if (abortController.signal.aborted) {
        emitTurnEnd("interrupted");
        return;
      }
      stepCount += 1;
      turnStats.steps = stepCount;

      while (session.queuedSteers.length > 0) {
        const steered = session.queuedSteers.shift()!;
        session.messages.push(
          await prepareGatewayUserMessage({
            input: steered,
            imageCapable: modelInfo.imageInput,
            visionModel: configuredVisionModel,
            baseURL,
            http1,
            accounts: pool.accounts,
            accountStore,
            strategy,
            signal: abortController.signal,
          }),
        );
        persist();
      }

      // The gateway stream is stateless, so the whole retained history rides
      // every step; bound it before sending rather than after it is too late.
      // Pick the paying account first: over the budget, condensing the oldest
      // turns costs one completion on that key. A short cooldown (a dropped
      // stream costs five seconds) is waited out rather than failed.
      const selection = await selectCandidatesWithWait({
        accountStore,
        accounts: pool.accounts,
        strategy,
        modelMinimumPlan: modelInfo.minimumPlan,
        signal: abortController.signal,
      });
      if (selection.candidates.length === 0) {
        if (selection.allCoolingDown) {
          throw new GatewayError(
            "All Command Code accounts are cooling down. Retry shortly or reset cooldowns in Settings.",
            "rate-limit",
            429,
            true,
          );
        }
        throw new GatewayError(
          "No enabled Command Code accounts. Add a key in Settings -> Plugins -> Command Code API, or import this machine's `cmd login`.",
          "unauthorized",
          401,
          false,
        );
      }
      const candidates = selection.candidates;

      const compacted = await compactWithSummary(session.messages, (request) =>
        completeGatewayText({
          apiKey: candidates[0]!.apiKey,
          baseURL,
          http1,
          cwd: session.cwd,
          model: modelInfo.id,
          system: request.system,
          messages: request.messages,
          maxTokens: request.maxTokens,
          signal: abortController.signal,
        }),
      );
      if (compacted !== session.messages) {
        // A fresh array is only returned when the trim rewrote the history;
        // compare by reference so an in-place no-op does not claim a compaction.
        const changed =
          compacted.length !== session.messages.length ||
          compacted.some((message, index) => message !== session.messages[index]);
        session.messages = compacted;
        persist();
        if (changed) emit(session.threadId, [{ kind: "context.compacted" }]);
      }

      let assistantBlocks: GatewayContentBlock[] = [];
      pendingCalls = [];
      let reasoningItemId: string | null = null;
      let reasoningText = "";
      let messageItemId: string | null = null;
      let messageText = "";
      let stepUsage: GatewayUsage | undefined;
      const systemHash = hashText(system);
      const toolsHash = hashText(JSON.stringify(tools.map((tool) => [tool.name, tool.parameters])));

      const attemptErrors: Array<{ label: string; keyPreview: string; message: string }> = [];

      for (let attemptIdx = 0; attemptIdx < candidates.length; attemptIdx += 1) {
        const candidate = candidates[attemptIdx]!;
        assistantBlocks = [];
        pendingCalls = [];
        reasoningItemId = null;
        reasoningText = "";
        messageItemId = null;
        messageText = "";
        stepUsage = undefined;
        let stepEmitted = false;

        const closeReasoning = () => {
          if (!reasoningItemId) return;
          const id = reasoningItemId;
          reasoningItemId = null;
          if (reasoningText.length > 0) {
            assistantBlocks.push({ type: "reasoning", text: reasoningText });
          }
          emit(session.threadId, [
            {
              kind: "item.textClose",
              channel: "reasoningText",
              key: { providerItemId: id, channel: "reasoningText" },
              text: reasoningText,
            },
            {
              kind: "item.close",
              key: { providerItemId: id, channel: "reasoningText" },
              status: "completed",
              item: { type: "reasoning", content: reasoningText ? [reasoningText] : [], summary: [] },
            },
          ]);
          reasoningText = "";
        };

        const closeMessage = () => {
          if (!messageItemId) return;
          const id = messageItemId;
          messageItemId = null;
          if (messageText.length > 0) {
            assistantBlocks.push({ type: "text", text: messageText });
          }
          emit(session.threadId, [
            {
              kind: "item.textClose",
              channel: "agentMessage",
              key: { providerItemId: id, channel: "agentMessage" },
              text: messageText,
            },
            {
              kind: "item.close",
              key: { providerItemId: id, channel: "agentMessage" },
              status: "completed",
              item: { type: "agentMessage", text: messageText },
            },
          ]);
          messageText = "";
        };

        try {
          for await (const ev of streamGatewayGenerate({
            apiKey: candidate.apiKey,
            baseURL,
            http1,
            cwd: session.cwd,
            model: modelInfo.id,
            system,
            messages: session.messages,
            tools,
            reasoningEffort: options.reasoningLevel,
            signal: abortController.signal,
          })) {
            stepEmitted = true;
            switch (ev.type) {
              case "reasoning-start":
                if (!reasoningItemId) {
                  reasoningItemId = `rsn_${randomUUID().slice(0, 8)}`;
                  reasoningText = "";
                  emit(session.threadId, [
                    {
                      kind: "item.open",
                      key: { providerItemId: reasoningItemId, channel: "reasoningText" },
                      item: { type: "reasoning", content: [], summary: [] },
                    },
                  ]);
                }
                break;
              case "reasoning-delta":
                if (!reasoningItemId) {
                  reasoningItemId = `rsn_${randomUUID().slice(0, 8)}`;
                  emit(session.threadId, [
                    {
                      kind: "item.open",
                      key: { providerItemId: reasoningItemId, channel: "reasoningText" },
                      item: { type: "reasoning", content: [], summary: [] },
                    },
                  ]);
                }
                reasoningText += ev.text;
                emit(session.threadId, [
                  {
                    kind: "item.textDelta",
                    channel: "reasoningText",
                    key: { providerItemId: reasoningItemId, channel: "reasoningText" },
                    text: ev.text,
                  },
                ]);
                break;
              case "reasoning-end":
                closeReasoning();
                break;
              case "text-start":
                closeReasoning();
                if (!messageItemId) {
                  messageItemId = `msg_${randomUUID().slice(0, 8)}`;
                  messageText = "";
                  emit(session.threadId, [
                    {
                      kind: "item.open",
                      key: { providerItemId: messageItemId, channel: "agentMessage" },
                      item: { type: "agentMessage", text: "" },
                    },
                  ]);
                }
                break;
              case "text-delta":
                closeReasoning();
                if (!messageItemId) {
                  messageItemId = `msg_${randomUUID().slice(0, 8)}`;
                  emit(session.threadId, [
                    {
                      kind: "item.open",
                      key: { providerItemId: messageItemId, channel: "agentMessage" },
                      item: { type: "agentMessage", text: "" },
                    },
                  ]);
                }
                messageText += ev.text;
                emit(session.threadId, [
                  {
                    kind: "item.textDelta",
                    channel: "agentMessage",
                    key: { providerItemId: messageItemId, channel: "agentMessage" },
                    text: ev.text,
                  },
                ]);
                break;
              case "text-end":
                closeMessage();
                break;
              case "tool-call":
                closeReasoning();
                closeMessage();
                pendingCalls.push({
                  callId: ev.callId || `call_${randomUUID().slice(0, 12)}`,
                  name: ev.name,
                  input: ev.input,
                });
                break;
              case "usage":
                stepUsage = ev.usage;
                break;
              case "finish":
                if (!stepUsage && ev.usage) stepUsage = ev.usage;
                break;
            }
          }

          closeReasoning();
          closeMessage();
          accountStore.markSuccess(candidate.fingerprint);
          store.appendDebug({
            event: "step",
            thread: session.providerThreadId,
            step: stepCount,
            key: maskApiKey(candidate.apiKey),
            cached: stepUsage?.cacheReadTokens ?? 0,
            uncached: stepUsage?.inputTokens ?? 0,
            output: (stepUsage?.outputTokens ?? 0) + (stepUsage?.reasoningTokens ?? 0),
            messages: session.messages.length,
            systemHash,
            headHash: hashText(system.slice(0, 800)),
            extraHash: hashText(options.instructions ?? ""),
            sysLen: system.length,
            toolsHash,
            prefixHash: hashText(JSON.stringify(session.messages.slice(0, -1))),
            lastHash: hashText(JSON.stringify(session.messages.at(-1) ?? null)),
          });
          break;
        } catch (err) {
          if (abortController.signal.aborted) {
            throw err;
          }
          if (err instanceof GatewayError && isAccountSwitchableCategory(err.category)) {
            accountStore.markFailure(candidate.fingerprint, {
              category: err.category,
              message: err.message,
              retryAfterMs: err.retryAfterMs,
            });
            attemptErrors.push({
              label: candidate.label,
              keyPreview: maskApiKey(candidate.apiKey),
              message: err.message,
            });
            if (!stepEmitted && attemptIdx + 1 < candidates.length) {
              const nextCandidate = candidates[attemptIdx + 1]!;
              emit(session.threadId, [
                buildRateLimitDelta(
                  {
                    accountLabel: candidate.label,
                    accountKey: maskApiKey(candidate.apiKey),
                    reason: err.message,
                    ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }),
                  },
                  "warning",
                ),
              ]);
              args.onAccountSwitch?.({
                fromLabel: candidate.label,
                toLabel: nextCandidate.label,
                reason: err.message,
              });
              continue;
            }
            if (attemptErrors.length > 1) {
              emit(session.threadId, [
                buildRateLimitDelta(
                  {
                    accountLabel: candidate.label,
                    accountKey: maskApiKey(candidate.apiKey),
                    reason: err.message,
                    ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }),
                  },
                  "blocked",
                ),
              ]);
              throw new GatewayError(
                `All ${attemptErrors.length} Command Code accounts failed: ${attemptErrors
                  .map((e) => `${e.label} (${e.keyPreview}): ${e.message}`)
                  .join(" | ")}`,
                err.category,
                err.httpStatus,
                false,
                err.retryAfterMs,
              );
            }
          }
          throw err;
        }
      }

      for (const call of pendingCalls) {
        assistantBlocks.push({
          type: "tool-call",
          toolCallId: sanitizeToolCallId(call.callId),
          toolName: call.name,
          input: call.input,
        });
      }

      if (assistantBlocks.length > 0) {
        session.messages.push({ role: "assistant", content: assistantBlocks });
        persist();
      }

      if (stepUsage) {
        const totals = addUsage(session.totalUsage, stepUsage);
        const usedContext = stepUsage.inputTokens + stepUsage.cacheReadTokens + stepUsage.outputTokens;
        emit(session.threadId, [
          {
            kind: "usage",
            last: {
              inputTokens: stepUsage.inputTokens,
              cachedInputTokens: stepUsage.cacheReadTokens,
              cacheReadInputTokens: stepUsage.cacheReadTokens,
              outputTokens: stepUsage.outputTokens,
              reasoningOutputTokens: stepUsage.reasoningTokens,
              totalTokens: usedContext,
            },
            total: { ...totals },
            modelContextWindow: modelInfo.contextWindow,
          },
          {
            kind: "contextWindow",
            attach: "currentOrLast",
            estimated: false,
            used: usedContext,
            size: modelInfo.contextWindow,
          },
        ]);
      }

      // A steer that arrived while the last step was streaming still has to be
      // answered in this turn: ending here left it queued and the sender with an
      // accepted input and no reply.
      if (pendingCalls.length === 0 && session.queuedSteers.length === 0) {
        emitTurnEnd("completed");
        return;
      }

      /** The item BB shows while the call runs; the close replaces it with the outcome. */
      const buildToolItem = (call: { name: string; input: Record<string, unknown> }): DeltaItemShape =>
        call.name === "bash"
          ? ({
              type: "command" as const,
              command: String(call.input.command ?? ""),
              cwd: session.cwd,
            })
          : call.name === "read_file"
            ? ({ type: "fileRead" as const, path: String(call.input.path ?? "") })
            : call.name === "grep" || call.name === "glob"
              ? ({
                  type: "search" as const,
                  mode: call.name === "glob" ? ("path" as const) : ("content" as const),
                  query: String(call.input.pattern ?? ""),
                })
              : call.name === "write_file" || call.name === "edit_file"
                ? ({
                    type: "fileChange" as const,
                    changes: [{ path: String(call.input.path ?? ""), kind: "update" as const }],
                  })
                : ({ type: "tool" as const, tool: call.name, args: call.input });

      const usedToolItemIds = new Map<string, number>();
      // Calls this turn stopped waiting for: they keep running, but the turn has
      // already closed their items and must not close them a second time.
      const abandoned = new Set<string>();

      const interruptedOutcome = (call: { callId: string; name: string; input: Record<string, unknown> }) => ({
        output: "[Interrupted] The turn was stopped before this tool finished.",
        isError: true,
        readOnly: isReadOnlyToolName(call.name),
        uiItem: buildToolItem(call),
      });

      const runOneCall = async (call: { callId: string; name: string; input: Record<string, unknown> }) => {
        // BB keys items by provider id, so two calls that arrive without an id
        // (or with a repeated one) must not collapse into a single item.
        let itemId = `tool_${call.callId}`;
        if (usedToolItemIds.has(itemId)) {
          usedToolItemIds.set(itemId, usedToolItemIds.get(itemId)! + 1);
          itemId = `${itemId}#${usedToolItemIds.get(itemId)}`;
        } else {
          usedToolItemIds.set(itemId, 0);
        }
        const initialItem = buildToolItem(call);

        emit(session.threadId, [
          { kind: "item.open", key: { providerItemId: itemId }, item: initialItem },
        ]);

        const toolCtx: ToolRunContext = {
          cwd: session.cwd,
          permissionMode: options.permissionMode,
          permissionScope: session.options.permissionScope,
          extraWriteRoots: [...extraWriteRoots, ...(approvals?.grants.list(session.threadId) ?? [])],
          currentItemId: itemId,
          ...(approvals !== undefined && approvalPolicy === "ask"
            ? {
                requestWriteApproval: async (req: {
                  reason: string;
                  itemId: string;
                  path?: string;
                  command?: string;
                }) => {
                  // A cancelled turn must not sit in the prompt for the full
                  // approval timeout: the abort wins and reads as a refusal.
                  const answer = await Promise.race([
                    approvals.ask({
                      threadId: session.threadId,
                      providerThreadId: session.providerThreadId,
                      reason: req.reason,
                      itemId: req.itemId,
                      ...(req.path === undefined ? {} : { path: req.path }),
                      ...(req.command === undefined ? {} : { command: req.command }),
                    }),
                    new Promise<ApprovalAnswer>((resolve) => {
                      const deny: ApprovalAnswer = { decision: "deny", writeRoots: [] };
                      if (abortController.signal.aborted) {
                        resolve(deny);
                        return;
                      }
                      abortController.signal.addEventListener("abort", () => resolve(deny), { once: true });
                    }),
                  ]);
                  // BB names the roots it granted; record them so later calls in
                  // this thread see the boundary BB agreed to.
                  if (answer.writeRoots.length > 0) {
                    approvals.grants.add(session.threadId, answer.writeRoots);
                  }
                  return {
                    decision: answer.decision,
                    ...(answer.failure === undefined ? {} : { failure: answer.failure }),
                  };
                },
                grantWriteRoot: (root: string) => approvals.grants.add(session.threadId, [root]),
              }
            : {}),
          threadId: session.threadId,
          providerThreadId: session.providerThreadId,
          disallowedTools: session.disallowedTools,
          dynamicTools: session.dynamicTools,
          toolCallTracker,
          signal: abortController.signal,
          autoBackgroundMs,
          ...(readFileVisionModel
            ? {
                analyzeImage: ({ path: imgPath, bytes, mimeType }) =>
                  describeImageWithVisionModel({
                    bytes,
                    mimeType,
                    sourceLabel: imgPath,
                    visionModel: readFileVisionModel,
                    baseURL,
                    http1,
                    accounts: pool.accounts,
                    accountStore,
                    strategy,
                    signal: abortController.signal,
                  }),
              }
            : {}),
          ...(call.name === "bash"
            ? {
                onOutputDelta: (text: string) => {
                  emit(session.threadId, [
                    {
                      kind: "item.outputDelta",
                      channel: "command",
                      key: { providerItemId: itemId },
                      text,
                    },
                  ]);
                },
              }
            : {}),
        };

        const outcome = await runToolSafely(call.name, call.input, toolCtx);

        // The turn may already have ended on the abort path; a late close would
        // land on a finished turn.
        if (!abandoned.has(call.callId)) {
          emit(session.threadId, [
            {
              kind: "item.close",
              key: { providerItemId: itemId },
              status: abortController.signal.aborted
                ? "interrupted"
                : outcome.isError
                  ? "failed"
                  : "completed",
              item: outcome.uiItem,
              resultText: outcome.output,
            },
          ]);
        }

        return { call, outcome };
      };

      /**
       * A tool that never returns used to pin the loop: the turn stayed "running"
       * long after Stop. Race every call against the abort signal so the loop
       * always advances, and answer the abandoned call with an interrupted result.
       */
      const runOneCallUnlessAborted = async (call: {
        callId: string;
        name: string;
        input: Record<string, unknown>;
      }) => {
        if (abortController.signal.aborted) {
          abandoned.add(call.callId);
          return { call, outcome: interruptedOutcome(call) };
        }
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<"aborted">((resolve) => {
          onAbort = () => resolve("aborted");
          abortController.signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          const running = runOneCall(call);
          // The abandoned call may still reject later; keep that off the turn.
          running.catch(() => {});
          const raced = await Promise.race([running, aborted]);
          if (raced !== "aborted") return raced;
          abandoned.add(call.callId);
          return { call, outcome: interruptedOutcome(call) };
        } finally {
          if (onAbort) abortController.signal.removeEventListener("abort", onAbort);
        }
      };

      // Run consecutive read-only tool calls concurrently; serialize state-mutating calls.
      const outcomes: Array<{ call: { callId: string; name: string; input: Record<string, unknown> }; outcome: Awaited<ReturnType<typeof executeToolCall>> }> = [];
      let idx = 0;
      while (idx < pendingCalls.length) {
        if (abortController.signal.aborted) break;
        if (isReadOnlyToolName(pendingCalls[idx]!.name)) {
          const batch: typeof pendingCalls = [];
          while (idx < pendingCalls.length && isReadOnlyToolName(pendingCalls[idx]!.name)) {
            batch.push(pendingCalls[idx]!);
            idx += 1;
          }
          const batchResults = await Promise.all(batch.map((c) => runOneCallUnlessAborted(c)));
          outcomes.push(...batchResults);
        } else {
          outcomes.push(await runOneCallUnlessAborted(pendingCalls[idx]!));
          idx += 1;
        }
      }

      for (const { call, outcome } of outcomes) {
        answeredIds.add(call.callId);
        session.messages.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: sanitizeToolCallId(call.callId),
              toolName: call.name,
              output: {
                type: outcome.isError ? "error-text" : "text",
                value: outcome.output || "(no output)",
              },
            },
          ],
        });
      }
      if (outcomes.length > 0) persist();

      if (abortController.signal.aborted) {
        repairUnansweredToolCalls();
        emitTurnEnd("interrupted");
        return;
      }
    }

    // Hitting the configured step budget is a normal stopping point, not a
    // provider failure: report it in a form that does not render as an error.
    const limitMsg = `Reached maxTurns limit (${maxTurns}). Send another message to continue.`;
    emit(session.threadId, [
      {
        kind: "provider.warning",
        category: "general",
        summary: limitMsg,
        details: limitMsg,
      },
    ]);
    emitTurnEnd("completed");
  } catch (err) {
    repairUnansweredToolCalls();
    if (abortController.signal.aborted) {
      emitTurnEnd("interrupted");
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const category = err instanceof GatewayError ? err.category : "unknown";
    const httpStatusCode = err instanceof GatewayError ? err.httpStatus : null;
    emit(session.threadId, [
      {
        kind: "provider.error",
        category,
        errorInfo: { category, httpStatusCode, providerCode: null },
        message: msg,
        settlesTurn: true,
      },
    ]);
    emitTurnEnd("failed", msg);
  } finally {
    session.running = false;
    session.activeAbort = null;
    persist();
  }
}
