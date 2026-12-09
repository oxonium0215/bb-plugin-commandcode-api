import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import {
  DEFAULT_BASE_URL,
  FALLBACK_MODELS,
  GATEWAY_EFFORTS,
  SERVER_FALLBACK_MODELS,
  TEXT_ONLY_MODELS,
  type GatewayEffort,
} from "./constants.js";
import {
  canPlanAccessModel,
  formatPlanLabel,
  getPlanRank,
  type DetectedAccountPlan,
} from "./plan.js";

const CATALOG_URL =
  "https://unpkg.com/command-code@latest/dist/bundled/command-code-knowledge/reference/models.md";
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const FALLBACK_CONTEXT_WINDOW = 262_144;

interface CatalogEntry {
  minPlan: string;
  efforts?: readonly GatewayEffort[];
}

export interface DiscoveredModel {
  id: string;
  displayName: string;
  description: string;
  contextWindow: number;
  efforts: readonly GatewayEffort[];
  defaultEffort: GatewayEffort;
  imageInput: boolean;
  isDefault: boolean;
  minimumPlan: string | null;
  minimumPlanLabel: string | null;
}

export interface VisionModelOption {
  id: string;
  displayName: string;
  minimumPlanLabel: string | null;
}

interface CacheSlot {
  baseURL: string;
  expiresAt: number;
  models: DiscoveredModel[];
}

let cache: CacheSlot | null = null;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function canonicalModelId(id: string): string {
  return id.toLowerCase().replace(/-\d{8}$/, "");
}

export function isImageCapable(modelId: string): boolean {
  return !TEXT_ONLY_MODELS.has(canonicalModelId(modelId));
}

function parseEfforts(raw: string): GatewayEffort[] | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "—" || trimmed === "-") return undefined;
  const effortSet = new Set<string>(GATEWAY_EFFORTS);
  const parsed = trimmed
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p): p is GatewayEffort => effortSet.has(p));
  return parsed.length > 0 ? parsed : undefined;
}

function parseEffortsArray(raw: unknown): GatewayEffort[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const effortSet = new Set<string>(GATEWAY_EFFORTS);
  const parsed = raw
    .map((v) => (typeof v === "string" ? v.trim().toLowerCase() : ""))
    .filter((p): p is GatewayEffort => effortSet.has(p));
  return parsed.length > 0 ? parsed : undefined;
}

export function parseModelsMarkdown(markdown: string): Map<string, CatalogEntry> {
  const byId = new Map<string, CatalogEntry>();
  for (const line of markdown.split("\n")) {
    if (!line.trimStart().startsWith("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    const id = cells[1]?.startsWith("`") ? cells[1].replace(/`/g, "") : undefined;
    const minPlan = cells[6];
    if (!id || !minPlan) continue;
    const efforts = parseEfforts(cells[4] ?? "");
    byId.set(id, { minPlan, ...(efforts ? { efforts } : {}) });
  }
  return byId;
}

function pickDefaultEffort(efforts: readonly GatewayEffort[]): GatewayEffort {
  if (efforts.includes("high")) return "high";
  if (efforts.includes("medium")) return "medium";
  return efforts[efforts.length - 1] ?? "medium";
}

function formatDisplayName(id: string, rawName?: string): string {
  const base = rawName && rawName.trim().length > 0 ? rawName.trim() : id.split("/").pop() ?? id;
  return id.endsWith("-free") && !/free/i.test(base) ? `${base} (free)` : base;
}

function fallbackDiscoveredModels(): DiscoveredModel[] {
  return FALLBACK_MODELS.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    description: m.description,
    contextWindow: m.contextWindow,
    efforts: m.efforts,
    defaultEffort: m.defaultEffort,
    imageInput: isImageCapable(m.id),
    isDefault: m.isDefault,
    minimumPlan: "individual-go",
    minimumPlanLabel: "Go",
  }));
}

function parseClientCatalogPayload(payload: unknown): DiscoveredModel[] | null {
  if (!isRecord(payload)) return null;
  const rawList = Array.isArray(payload.models) ? payload.models : null;
  if (!rawList || rawList.length === 0) return null;

  const models: DiscoveredModel[] = [];
  for (const raw of rawList) {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) continue;
    if (raw.hidden === true) continue;

    const display = isRecord(raw.display) ? raw.display : undefined;
    const label =
      (typeof display?.label === "string" && display.label.trim()) ||
      (typeof raw.name === "string" && raw.name.trim()) ||
      undefined;
    const desc = typeof display?.description === "string" ? display.description.trim() : "";

    const ctx =
      typeof raw.context_length === "number" && raw.context_length > 0
        ? raw.context_length
        : typeof raw.context_window === "number" && raw.context_window > 0
          ? raw.context_window
          : FALLBACK_CONTEXT_WINDOW;

    const efforts = parseEffortsArray(raw.reasoningEfforts) ?? ["low", "medium", "high"];
    const modalities = Array.isArray(raw.inputModalities) ? raw.inputModalities : null;
    const imageInput = modalities ? modalities.includes("image") : isImageCapable(raw.id);
    const minimumPlan = typeof raw.minimumPlan === "string" && raw.minimumPlan.trim() ? raw.minimumPlan.trim() : null;
    const minimumPlanLabel = formatPlanLabel(minimumPlan);

    const planTag = minimumPlanLabel ? `Command Code ${minimumPlanLabel}` : "Command Code";
    const ctxTag = `${Math.round(ctx / 1000)}k ctx`;
    const description = desc ? `${planTag} · ${ctxTag} — ${desc}` : `${planTag} (${ctxTag})`;

    models.push({
      id: raw.id,
      displayName: formatDisplayName(raw.id, label),
      description,
      contextWindow: ctx,
      efforts,
      defaultEffort: pickDefaultEffort(efforts),
      imageInput,
      isDefault: raw.id === "deepseek/deepseek-v4.1-flash",
      minimumPlan,
      minimumPlanLabel,
    });
  }

  return models.length > 0 ? models : null;
}

/**
 * Fetch the full non-hidden Command Code model catalog from `/provider/v1/models?view=client`,
 * falling back to `/provider/v1/models` + `models.md` and curated offline defaults.
 */
export async function listAllCatalogModels(baseURL = DEFAULT_BASE_URL): Promise<DiscoveredModel[]> {
  const cleanBase = baseURL.replace(/\/+$/, "");
  if (cache && cache.baseURL === cleanBase && Date.now() < cache.expiresAt) {
    return cache.models;
  }

  try {
    const clientRes = await fetch(`${cleanBase}/provider/v1/models?view=client`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });

    if (clientRes.ok) {
      const clientPayload = (await clientRes.json()) as unknown;
      const parsed = parseClientCatalogPayload(clientPayload);
      if (parsed && parsed.length > 0) {
        if (!parsed.some((m) => m.isDefault)) parsed[0]!.isDefault = true;
        parsed.sort((a, b) => {
          if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
          return a.id.localeCompare(b.id);
        });
        cache = { baseURL: cleanBase, expiresAt: Date.now() + CATALOG_TTL_MS, models: parsed };
        return parsed;
      }
    }

    const [modelsRes, catalogRes] = await Promise.all([
      fetch(`${cleanBase}/provider/v1/models`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
      }),
      fetch(CATALOG_URL, {
        headers: { accept: "text/markdown" },
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
      }),
    ]);

    if (!modelsRes.ok || !catalogRes.ok) {
      return fallbackDiscoveredModels();
    }

    const payload = (await modelsRes.json()) as unknown;
    const catalog = parseModelsMarkdown(await catalogRes.text());
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      return fallbackDiscoveredModels();
    }

    const models: DiscoveredModel[] = [];
    for (const raw of payload.data) {
      if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) continue;
      const entry = catalog.get(raw.id);
      if (!entry) continue;
      const minWord = entry.minPlan.split(/\s+/)[0] ?? "Go";
      const minPlanLabel = formatPlanLabel(minWord);
      const efforts = entry.efforts ?? ["low", "medium", "high"];
      const ctx =
        typeof raw.context_length === "number" && raw.context_length > 0
          ? raw.context_length
          : typeof raw.context_window === "number" && raw.context_window > 0
            ? raw.context_window
            : FALLBACK_CONTEXT_WINDOW;
      models.push({
        id: raw.id,
        displayName: formatDisplayName(raw.id, typeof raw.name === "string" ? raw.name : undefined),
        description: `Command Code ${minPlanLabel ?? "Go"} (${Math.round(ctx / 1000)}k context)`,
        contextWindow: ctx,
        efforts,
        defaultEffort: pickDefaultEffort(efforts),
        imageInput: isImageCapable(raw.id),
        isDefault: raw.id === "deepseek/deepseek-v4.1-flash",
        minimumPlan: minWord.toLowerCase(),
        minimumPlanLabel: minPlanLabel,
      });
    }

    if (models.length === 0) {
      return fallbackDiscoveredModels();
    }

    if (!models.some((m) => m.isDefault)) {
      models[0]!.isDefault = true;
    }

    models.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.id.localeCompare(b.id);
    });

    cache = { baseURL: cleanBase, expiresAt: Date.now() + CATALOG_TTL_MS, models };
    return models;
  } catch {
    return fallbackDiscoveredModels();
  }
}

export async function listAccessibleModels(args?: {
  baseURL?: string;
  accountPlans?: readonly Pick<DetectedAccountPlan, "planId" | "hasExtraCredits">[];
}): Promise<DiscoveredModel[]> {
  const all = await listAllCatalogModels(args?.baseURL ?? DEFAULT_BASE_URL);
  const plans = args?.accountPlans ?? [];

  const filtered = all.filter((m) => {
    if (plans.length === 0) {
      return (getPlanRank(m.minimumPlan) ?? 1) <= 1;
    }
    return plans.some((p) =>
      canPlanAccessModel({
        accountPlanId: p.planId,
        hasExtraCredits: p.hasExtraCredits,
        modelMinimumPlan: m.minimumPlan,
      }),
    );
  });

  const result = filtered.length > 0 ? filtered : fallbackDiscoveredModels();
  if (!result.some((m) => m.isDefault) && result.length > 0) {
    return [{ ...result[0]!, isDefault: true }, ...result.slice(1)];
  }
  return result;
}

export async function listGoModels(baseURL = DEFAULT_BASE_URL): Promise<DiscoveredModel[]> {
  return listAccessibleModels({ baseURL });
}

export async function listVisionModelOptions(args?: {
  baseURL?: string;
  accountPlans?: readonly Pick<DetectedAccountPlan, "planId" | "hasExtraCredits">[];
}): Promise<VisionModelOption[]> {
  const accessible = await listAccessibleModels(args);
  return accessible
    .filter((m) => m.imageInput)
    .map((m) => ({
      id: m.id,
      displayName: m.displayName,
      minimumPlanLabel: m.minimumPlanLabel,
    }));
}

export function pickBestVisionModel(args: {
  models: readonly DiscoveredModel[];
  configuredVisionModel?: string | null;
  mainModel?: DiscoveredModel | null;
}): DiscoveredModel | null {
  const configured = args.configuredVisionModel?.trim() || "same";
  if (configured === "off") return null;

  if (configured === "same") {
    return args.mainModel?.imageInput ? args.mainModel : null;
  }

  if (configured === "auto") {
    if (args.mainModel?.imageInput) return args.mainModel;
    return (
      args.models.find((m) => m.id === "deepseek/deepseek-v4.1-flash" && m.imageInput) ??
      args.models.find((m) => m.imageInput) ??
      null
    );
  }

  const exact = args.models.find((m) => m.id === configured);
  if (exact) return exact;
  return {
    id: configured,
    displayName: formatDisplayName(configured),
    description: `Configured vision model (${configured})`,
    contextWindow: FALLBACK_CONTEXT_WINDOW,
    efforts: ["low", "medium", "high"],
    defaultEffort: "low",
    imageInput: true,
    isDefault: false,
    minimumPlan: null,
    minimumPlanLabel: null,
  };
}

export function toAvailableModels(models: readonly DiscoveredModel[]): AvailableModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    model: m.id,
    description: m.description,
    isDefault: m.isDefault,
    defaultReasoningEffort: m.defaultEffort,
    reasoningDiscovery: "known",
    supportedReasoningEfforts: m.efforts.map((effort) => ({
      reasoningEffort: effort,
      label: effort,
      description: effort,
    })),
  }));
}

/** The picker entry for a selected model the catalog no longer lists. */
function fallbackAvailableModel(id: string): AvailableModel {
  const known = SERVER_FALLBACK_MODELS.find((m) => m.id === id);
  if (known) {
    return {
      id: known.id,
      model: known.id,
      displayName: known.displayName,
      description: known.description,
      isDefault: known.isDefault,
      defaultReasoningEffort: known.defaultReasoningEffort,
      reasoningDiscovery: "known",
      supportedReasoningEfforts: known.supportedReasoningEfforts.map((effort) => ({
        reasoningEffort: effort.reasoningEffort,
        ...(effort.label ? { label: effort.label } : {}),
        description: effort.description,
      })),
    };
  }
  return {
    id,
    model: id,
    displayName: formatDisplayName(id),
    description: "Selected model (not in the Command Code catalog)",
    isDefault: false,
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: ["low", "medium", "high"].map((effort) => ({
      reasoningEffort: effort,
      label: effort,
      description: effort,
    })),
  };
}

/**
 * Keep the model a thread was created with selectable. Plan filtering or a
 * renamed catalog can hide it, which would leave the picker with nothing to
 * show; the entry goes to the front, once, and no catalog entry is dropped.
 */
export function withSelectedModel(
  models: readonly AvailableModel[],
  selectedModel: string | undefined,
): AvailableModel[] {
  const id = selectedModel?.trim();
  if (!id || models.some((m) => m.id === id)) return [...models];
  return [fallbackAvailableModel(id), ...models];
}

export async function resolveModelInfo(
  modelId: string | undefined,
  baseURL = DEFAULT_BASE_URL,
  accountPlans?: readonly Pick<DetectedAccountPlan, "planId" | "hasExtraCredits">[],
): Promise<DiscoveredModel> {
  const all = await listAllCatalogModels(baseURL);
  if (modelId) {
    const exactAll = all.find((m) => m.id === modelId);
    if (exactAll) return exactAll;
    return {
      id: modelId,
      displayName: formatDisplayName(modelId),
      description: "Custom Command Code model",
      contextWindow: FALLBACK_CONTEXT_WINDOW,
      efforts: ["low", "medium", "high"],
      defaultEffort: "high",
      imageInput: isImageCapable(modelId),
      isDefault: false,
      minimumPlan: null,
      minimumPlanLabel: null,
    };
  }
  const accessible = await listAccessibleModels({ baseURL, accountPlans });
  return accessible.find((m) => m.isDefault) ?? accessible[0]!;
}
