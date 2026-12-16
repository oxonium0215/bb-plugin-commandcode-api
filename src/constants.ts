import type { PluginProviderFallbackModel } from "@get-bb/plugin-sdk";

export const PROVIDER_ID = "commandcode-api";
export const PROVIDER_DISPLAY_NAME = "Command Code API";

export const DEFAULT_BASE_URL = "https://api.commandcode.ai";
export const CC_VERSION = "1.96.3";
export const DEFAULT_MAX_TOKENS = 64_000;
export const DEFAULT_MAX_TURNS = 300;
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const STREAM_IDLE_TIMEOUT_MS = 300_000;

export const GATEWAY_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type GatewayEffort = (typeof GATEWAY_EFFORTS)[number];

export const TEXT_ONLY_MODELS = new Set([
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-flash-fast",
  "zai-org/glm-5.3",
  "zai-org/glm-5.2",
  "zai-org/glm-5.2-fast",
  "zai-org/glm-5.1",
  "zai-org/glm-5",
  "minimaxai/minimax-m2.7",
  "minimax/minimax-m2.7-free",
  "minimaxai/minimax-m2.5",
  "xiaomi/mimo-v2.5-pro",
  "qwen/qwen3.6-max-preview",
  "qwen/qwen3.7-max",
  "stepfun/step-3.5-flash",
  "tencent/hy4-preview",
  "tencent/hy3",
  "tencent/hy3-paid",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "poolside/laguna-s-2.1-free",
  "inclusionai/ling-3.0-flash-free",
  "xai/grok-4.6",
]);

export interface FallbackModelSpec {
  id: string;
  displayName: string;
  description: string;
  contextWindow: number;
  efforts: readonly GatewayEffort[];
  defaultEffort: GatewayEffort;
  isDefault: boolean;
}

export const FALLBACK_MODELS: readonly FallbackModelSpec[] = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    description: "Fast reasoning & coding model on Command Code.",
    contextWindow: 1_000_000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    isDefault: true,
  },
  {
    id: "deepseek/deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro",
    description: "DeepSeek flagship reasoning model on Command Code.",
    contextWindow: 1_000_000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    isDefault: false,
  },
  {
    id: "deepseek/deepseek-v4-flash",
    displayName: "DeepSeek V4 Flash",
    description: "Low-latency DeepSeek Flash model.",
    contextWindow: 1_000_000,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    isDefault: false,
  },
  {
    id: "zai-org/glm-5.3",
    displayName: "GLM 5.3",
    description: "Z.ai GLM 5.3 coding model.",
    contextWindow: 262_144,
    efforts: ["low", "medium", "high", "max"],
    defaultEffort: "high",
    isDefault: false,
  },
  {
    id: "minimaxai/minimax-m2.7",
    displayName: "MiniMax M2.7",
    description: "MiniMax M2.7 model on Command Code.",
    contextWindow: 262_144,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    isDefault: false,
  },
];

export const SERVER_FALLBACK_MODELS: readonly PluginProviderFallbackModel[] =
  FALLBACK_MODELS.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    description: m.description,
    defaultReasoningEffort: m.defaultEffort,
    isDefault: m.isDefault,
    supportedReasoningEfforts: m.efforts.map((effort) => ({
      reasoningEffort: effort,
      description: effort,
    })),
  }));
