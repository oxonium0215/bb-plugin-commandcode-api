import { logWarn } from "./log.js";
import { arch, platform } from "node:os";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import {
  CC_VERSION,
  DEFAULT_BASE_URL,
  DEFAULT_MAX_TOKENS,
  GATEWAY_EFFORTS,
  STREAM_IDLE_TIMEOUT_MS,
  type GatewayEffort,
} from "./constants.js";

export interface GatewayToolDef {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export type GatewayContentBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "image"; image: string; mimeType: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown };

export type GatewayMessage =
  | { role: "assistant"; content: GatewayContentBlock[] }
  | {
      role: "user";
      content:
        | string
        | Array<
            | { type: "text"; text: string }
            | { type: "image"; image: string; mimeType: string }
          >;
    }
  | {
      role: "tool";
      content: Array<{
        type: "tool-result";
        toolCallId: string;
        toolName: string;
        output: { type: "text" | "error-text"; value: string };
      }>;
    };

export interface GatewayUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
}

export type GatewayStreamEvent =
  | { type: "reasoning-start" }
  | { type: "reasoning-delta"; text: string }
  | { type: "reasoning-end" }
  | { type: "text-start" }
  | { type: "text-delta"; text: string }
  | { type: "text-end" }
  | {
      type: "tool-call";
      callId: string;
      name: string;
      input: Record<string, unknown>;
    }
  | { type: "usage"; usage: GatewayUsage }
  | { type: "finish"; finishReason: string; usage?: GatewayUsage };

export type GatewayErrorCategory =
  | "unauthorized"
  | "policy"
  | "rate-limit"
  | "budget-exceeded"
  | "context-window-exceeded"
  | "bad-request"
  | "connection-failed"
  | "stream-disconnected"
  | "overloaded"
  | "internal"
  | "unknown";

export class GatewayError extends Error {
  readonly category: GatewayErrorCategory;
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    category: GatewayErrorCategory,
    httpStatus: number | null = null,
    retryable = false,
    retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "GatewayError";
    this.category = category;
    this.httpStatus = httpStatus;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isAccountSwitchableCategory(
  category: GatewayErrorCategory,
): boolean {
  switch (category) {
    case "unauthorized":
    case "budget-exceeded":
    case "rate-limit":
    case "policy":
    case "overloaded":
    case "connection-failed":
    case "stream-disconnected":
      return true;
    default:
      return false;
  }
}

const NULL_ARGUMENT_HINT =
  "Leave this out by passing null unless you need a value other than the default.";

let http1Agent: Agent | undefined;

function getHttp1Dispatcher(): Dispatcher {
  http1Agent ??= new Agent({
    allowH2: false,
    keepAliveTimeout: 60_000,
    keepAliveMaxTimeout: 600_000,
  });
  return http1Agent;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowsNull(schema: Record<string, unknown>): boolean {
  if (schema.type === "null") return true;
  if (Array.isArray(schema.type) && schema.type.includes("null")) return true;
  if (schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  return (
    Array.isArray(schema.anyOf) &&
    schema.anyOf.some((s) => isRecord(s) && allowsNull(s))
  );
}

function optionalAsNull(
  property: Record<string, unknown>,
): Record<string, unknown> {
  const baseDesc =
    typeof property.description === "string" ? property.description.trim() : "";
  const description = baseDesc
    ? `${baseDesc} ${NULL_ARGUMENT_HINT}`
    : NULL_ARGUMENT_HINT;
  return {
    anyOf: [
      { ...property, description },
      {
        type: "null",
        description: "Use null when you do not need this argument.",
      },
    ],
  };
}

/**
 * Rewrite optional tool schema properties to accept explicit `null` because
 * the `/v1/generate` Responses backend treats every declared property as required.
 */
export function clientSchema(parameters: unknown): unknown {
  if (!isRecord(parameters)) return parameters;
  const schema: Record<string, unknown> = { ...parameters };
  if (isRecord(parameters.properties)) {
    const required = new Set(
      Array.isArray(parameters.required)
        ? parameters.required.filter((x): x is string => typeof x === "string")
        : [],
    );
    const properties: Record<string, unknown> = {};
    for (const [name, prop] of Object.entries(parameters.properties)) {
      const declared = clientSchema(prop);
      properties[name] =
        !required.has(name) && isRecord(declared) && !allowsNull(declared)
          ? optionalAsNull(declared)
          : declared;
    }
    schema.properties = properties;
  }
  if (parameters.items !== undefined) {
    schema.items = clientSchema(parameters.items);
  }
  if (Array.isArray(parameters.anyOf)) {
    schema.anyOf = parameters.anyOf.map(clientSchema);
  }
  return schema;
}

/**
 * Strip `null` values placed in optional properties when the gateway returns
 * arguments for a tool call.
 */
export function dropNullArguments(value: unknown, schema?: unknown): unknown {
  if (Array.isArray(value)) {
    const itemSchema = isRecord(schema) ? schema.items : undefined;
    return value.map((entry) => dropNullArguments(entry, itemSchema));
  }
  if (!isRecord(value)) return value;
  const properties =
    isRecord(schema) && isRecord(schema.properties)
      ? schema.properties
      : undefined;
  const required = new Set(
    isRecord(schema) && Array.isArray(schema.required)
      ? schema.required.filter((x): x is string => typeof x === "string")
      : [],
  );
  const dropped: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (entry === null) {
      const declared = properties?.[name];
      if (isRecord(declared) && !required.has(name) && !allowsNull(declared))
        continue;
    }
    dropped[name] = dropNullArguments(entry, properties?.[name]);
  }
  return dropped;
}

export function sanitizeToolCallId(id: string): string {
  const head = id.includes("|") ? id.split("|")[0]! : id;
  return head.length > 64 ? head.slice(0, 64) : head;
}

function gatewayErrorDetail(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const envelope =
      isRecord(parsed) && isRecord(parsed.error) ? parsed.error : parsed;
    if (isRecord(envelope)) {
      const msg =
        (typeof envelope.message === "string" && envelope.message.trim()) ||
        (typeof envelope.detail === "string" && envelope.detail.trim()) ||
        undefined;
      const code =
        typeof envelope.code === "string" ? envelope.code.trim() : undefined;
      if (msg) return code && !msg.includes(code) ? `${msg} [${code}]` : msg;
    }
  } catch {
    // Plain text / HTML error body falls through verbatim.
  }
  return trimmed.slice(0, 4000);
}

export function parseRetryAfterMs(
  retryAfterHeader: string | null,
  rawBody: string,
  now = Date.now(),
): number | null {
  if (retryAfterHeader) {
    const trimmedHeader = retryAfterHeader.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmedHeader)) {
      const sec = Number(trimmedHeader);
      if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
    }
    const parsedDate = Date.parse(trimmedHeader);
    if (Number.isFinite(parsedDate) && parsedDate > now) {
      return parsedDate - now;
    }
  }

  const trimmed = rawBody.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const envelope =
      isRecord(parsed) && isRecord(parsed.error) ? parsed.error : parsed;
    if (!isRecord(envelope)) return null;

    const rawMs = envelope.retryAfterMs ?? envelope.retry_after_ms;
    if (typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0) {
      return Math.round(rawMs);
    }

    const rawSec = envelope.retryAfter ?? envelope.retry_after;
    if (typeof rawSec === "number" && Number.isFinite(rawSec) && rawSec > 0) {
      return Math.round(rawSec * 1000);
    }
    if (typeof rawSec === "string" && /^\d+(?:\.\d+)?$/.test(rawSec.trim())) {
      const sec = Number(rawSec.trim());
      if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
    }

    const resetVal = envelope.resetsAt ?? envelope.resetAt ?? envelope.reset_at;
    if (typeof resetVal === "string") {
      const ms = Date.parse(resetVal);
      if (Number.isFinite(ms) && ms > now) return ms - now;
    } else if (typeof resetVal === "number" && Number.isFinite(resetVal)) {
      const targetMs = resetVal > 1e12 ? resetVal : resetVal * 1000;
      if (targetMs > now) return targetMs - now;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return null;
}

function classifyGatewayError(
  status: number | null,
  detail: string,
): { category: GatewayErrorCategory; retryable: boolean } {
  const upper = detail.toUpperCase();
  if (upper.includes("MODEL_NOT_IN_PLAN"))
    return { category: "policy", retryable: false };
  if (
    status === 402 ||
    upper.includes("PREMIUM_CREDITS_EXHAUSTED") ||
    upper.includes("QUOTA") ||
    upper.includes("INSUFFICIENT_CREDITS") ||
    upper.includes("INSUFFICIENT CREDITS") ||
    upper.includes("USAGE_LIMIT") ||
    upper.includes("SPEND_LIMIT") ||
    upper.includes("CREDIT_LIMIT")
  ) {
    return { category: "budget-exceeded", retryable: false };
  }
  if (
    status === 429 ||
    upper.includes("RATE_LIMITED") ||
    upper.includes("TOO_MANY_REQUESTS")
  ) {
    return { category: "rate-limit", retryable: true };
  }
  if (
    status === 401 ||
    status === 403 ||
    upper.includes("INVALID_API_KEY") ||
    upper.includes("UNAUTHORIZED")
  ) {
    return { category: "unauthorized", retryable: false };
  }
  if (status === 400) {
    return upper.includes("CONTEXT") ||
      upper.includes("TOO LONG") ||
      upper.includes("MAXIMUM CONTEXT")
      ? { category: "context-window-exceeded", retryable: false }
      : { category: "bad-request", retryable: false };
  }
  if (status !== null && status >= 500)
    return { category: "overloaded", retryable: true };
  return { category: "unknown", retryable: false };
}

function parseUsage(raw: unknown): GatewayUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const inDetails = isRecord(raw.inputTokenDetails)
    ? raw.inputTokenDetails
    : undefined;
  const outDetails = isRecord(raw.outputTokenDetails)
    ? raw.outputTokenDetails
    : undefined;
  const cacheRead =
    typeof inDetails?.cacheReadTokens === "number"
      ? inDetails.cacheReadTokens
      : 0;
  const totalIn = typeof raw.inputTokens === "number" ? raw.inputTokens : 0;
  const noCache =
    typeof inDetails?.noCacheTokens === "number"
      ? inDetails.noCacheTokens
      : undefined;
  const inputTokens = noCache ?? Math.max(0, totalIn - cacheRead);
  const outputTokens =
    typeof raw.outputTokens === "number"
      ? raw.outputTokens
      : typeof outDetails?.textTokens === "number"
        ? outDetails.textTokens
        : 0;
  const reasoningTokens =
    typeof outDetails?.reasoningTokens === "number"
      ? outDetails.reasoningTokens
      : 0;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheRead,
    reasoningTokens,
  };
}

export interface StreamGenerateArgs {
  apiKey: string;
  baseURL?: string;
  http1?: boolean;
  cwd: string;
  model: string;
  system: string;
  messages: GatewayMessage[];
  tools: GatewayToolDef[];
  reasoningEffort?: string;
  maxTokens?: number;
  signal?: AbortSignal;
}

/**
 * One non-tool completion over the same gateway stream. Used for work that is
 * not part of the conversation, such as condensing history before a turn.
 */
export async function completeGatewayText(
  args: Omit<StreamGenerateArgs, "tools" | "reasoningEffort">,
): Promise<string> {
  let text = "";
  for await (const event of streamGatewayGenerate({ ...args, tools: [] })) {
    if (event.type === "text-delta") text += event.text;
  }
  return text;
}
export async function* streamGatewayGenerate(
  args: StreamGenerateArgs,
): AsyncGenerator<GatewayStreamEvent> {
  const baseURL = (args.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const effortSet = new Set<string>(GATEWAY_EFFORTS);
  const params: Record<string, unknown> = {
    model: args.model,
    messages: args.messages,
    tools: args.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      input_schema: clientSchema(t.parameters),
    })),
    system: args.system,
    max_tokens: args.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
  };
  if (args.reasoningEffort && effortSet.has(args.reasoningEffort)) {
    params.reasoning_effort = args.reasoningEffort;
  }

  const body = JSON.stringify({
    config: {
      workingDir: args.cwd,
      date: new Date().toISOString().split("T")[0],
      environment: `${platform()}-${arch()}`,
      structure: [],
      isGitRepo: false,
      currentBranch: "",
      mainBranch: "",
      gitStatus: "",
      recentCommits: [],
    },
    memory: "",
    taste: "",
    skills: null,
    permissionMode: "standard",
    params,
  });

  const toolSchemaMap = new Map(args.tools.map((t) => [t.name, t.parameters]));
  const timeoutController = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const bumpIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timeoutController.abort(
        new Error(`Stream idle timeout after ${STREAM_IDLE_TIMEOUT_MS}ms`),
      );
    }, STREAM_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };

  const combinedSignal = args.signal
    ? AbortSignal.any([args.signal, timeoutController.signal])
    : timeoutController.signal;

  bumpIdleTimer();

  let response;
  try {
    response = await undiciFetch(`${baseURL}/v1/generate`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${args.apiKey}`,
        "content-type": "application/json",
        "user-agent": "cli",
        "x-command-code-version": CC_VERSION,
        "x-cli-environment": "production",
        "x-co-flag": "false",
      },
      body,
      signal: combinedSignal,
      dispatcher: args.http1 !== false ? getHttp1Dispatcher() : undefined,
    });
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer);
    if (args.signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new GatewayError(
      `Gateway connection failed: ${msg}`,
      "connection-failed",
      null,
      true,
    );
  }

  if (!response.ok) {
    if (idleTimer) clearTimeout(idleTimer);
    const raw = await response.text().catch(() => "");
    logWarn(
      `gateway HTTP ${response.status} [${args.model}]: ${raw.slice(0, 1000)}`,
    );
    const detail = gatewayErrorDetail(raw) ?? `HTTP ${response.status}`;
    const { category, retryable } = classifyGatewayError(
      response.status,
      detail,
    );
    const retryAfterMs = parseRetryAfterMs(
      response.headers.get("retry-after"),
      raw,
    );
    throw new GatewayError(
      `${detail} [model=${args.model}]`,
      category,
      response.status,
      retryable,
      retryAfterMs,
    );
  }

  if (!response.body) {
    if (idleTimer) clearTimeout(idleTimer);
    throw new GatewayError(
      "Gateway returned empty response body",
      "stream-disconnected",
      response.status,
      true,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let usageSeen = false;

  const processLine = (line: string): GatewayStreamEvent[] => {
    if (line.length === 0 || line.startsWith(":")) return [];
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isRecord(ev) || typeof ev.type !== "string") return [];

    switch (ev.type) {
      case "error": {
        logWarn(`stream error [${args.model}]: ${line.slice(0, 1000)}`);
        const errObj = isRecord(ev.error) ? ev.error : ev;
        const status =
          typeof errObj.statusCode === "number" ? errObj.statusCode : null;
        const bodyText =
          typeof errObj.responseBody === "string" ? errObj.responseBody : "";
        const msg =
          (typeof errObj.message === "string" && errObj.message.trim()) ||
          gatewayErrorDetail(bodyText) ||
          JSON.stringify(ev);
        const { category, retryable } = classifyGatewayError(status, msg);
        const retryAfterMs = parseRetryAfterMs(null, bodyText || line);
        throw new GatewayError(
          `${msg} [model=${args.model}]`,
          category,
          status,
          retryable,
          retryAfterMs,
        );
      }
      case "reasoning-start":
        return [{ type: "reasoning-start" }];
      case "reasoning-delta":
        return typeof ev.text === "string" && ev.text.length > 0
          ? [{ type: "reasoning-delta", text: ev.text }]
          : [];
      case "reasoning-end":
        return [{ type: "reasoning-end" }];
      case "text-start":
        return [{ type: "text-start" }];
      case "text-delta":
        return typeof ev.text === "string" && ev.text.length > 0
          ? [{ type: "text-delta", text: ev.text }]
          : [];
      case "text-end":
        return [{ type: "text-end" }];
      case "tool-call": {
        const rawId =
          typeof ev.toolCallId === "string"
            ? ev.toolCallId
            : typeof ev.id === "string"
              ? ev.id
              : "";
        const name = typeof ev.toolName === "string" ? ev.toolName : "";
        const rawInput = ev.input ?? ev.args ?? ev.arguments ?? {};
        const schema = toolSchemaMap.get(name);
        const cleaned = schema ? dropNullArguments(rawInput, schema) : rawInput;
        return [
          {
            type: "tool-call",
            callId: sanitizeToolCallId(rawId),
            name,
            input: isRecord(cleaned) ? cleaned : {},
          },
        ];
      }
      case "finish-step": {
        const usage = parseUsage(ev.usage ?? ev.totalUsage);
        if (usage && !usageSeen) {
          usageSeen = true;
          return [{ type: "usage", usage }];
        }
        return [];
      }
      case "finish": {
        const out: GatewayStreamEvent[] = [];
        const usage = parseUsage(ev.usage ?? ev.totalUsage);
        if (usage && !usageSeen) {
          usageSeen = true;
          out.push({ type: "usage", usage });
        }
        const reason =
          typeof ev.finishReason === "string"
            ? ev.finishReason
            : typeof ev.rawFinishReason === "string"
              ? ev.rawFinishReason
              : "stop";
        out.push({
          type: "finish",
          finishReason: reason,
          ...(usage ? { usage } : {}),
        });
        return out;
      }
      default:
        return [];
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      bumpIdleTimer();
      buffer += done ? "" : decoder.decode(value, { stream: !done });

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        for (const out of processLine(line)) {
          yield out;
          if (out.type === "finish") return;
        }
      }

      if (done) {
        const tail = buffer.trim();
        if (tail.length > 0) {
          for (const out of processLine(tail)) {
            yield out;
            if (out.type === "finish") return;
          }
        }
        throw new GatewayError(
          "Gateway stream closed without finish event",
          "stream-disconnected",
          response.status,
          true,
        );
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released stream lock.
    }
  }
}

export async function probeGatewayApiKey(args: {
  apiKey: string;
  baseURL?: string;
  http1?: boolean;
  model?: string;
}): Promise<{
  ok: boolean;
  status: "ready" | "rate-limit" | "exhausted" | "unauthorized" | "error";
  message: string;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("Probe timed out after 15s")),
    15_000,
  );
  timeout.unref?.();

  try {
    for await (const ev of streamGatewayGenerate({
      apiKey: args.apiKey,
      baseURL: args.baseURL ?? DEFAULT_BASE_URL,
      http1: args.http1 ?? true,
      cwd: process.cwd(),
      model: args.model ?? "deepseek/deepseek-v4.1-flash",
      system: "Reply with ok.",
      messages: [{ role: "user", content: "ok" }],
      tools: [],
      reasoningEffort: "low",
      maxTokens: 4,
      signal: controller.signal,
    })) {
      if (
        ev.type === "reasoning-start" ||
        ev.type === "reasoning-delta" ||
        ev.type === "text-start" ||
        ev.type === "text-delta" ||
        ev.type === "usage" ||
        ev.type === "finish"
      ) {
        controller.abort();
        return { ok: true, status: "ready", message: "API key verified." };
      }
    }
    return { ok: true, status: "ready", message: "API key verified." };
  } catch (err) {
    if (controller.signal.aborted && !(err instanceof GatewayError)) {
      const reason = controller.signal.reason;
      const msg = reason instanceof Error ? reason.message : "Probe aborted";
      if (!msg.includes("timed out")) {
        return { ok: true, status: "ready", message: "API key verified." };
      }
      return { ok: false, status: "error", message: msg };
    }
    if (err instanceof GatewayError) {
      if (err.category === "unauthorized") {
        return { ok: false, status: "unauthorized", message: err.message };
      }
      if (err.category === "budget-exceeded") {
        return { ok: false, status: "exhausted", message: err.message };
      }
      if (err.category === "rate-limit") {
        return { ok: false, status: "rate-limit", message: err.message };
      }
      return { ok: false, status: "error", message: err.message };
    }
    return {
      ok: false,
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}
