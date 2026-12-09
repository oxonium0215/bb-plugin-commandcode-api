import { extname } from "node:path";
import { mimeTypeFromExtension } from "@get-bb/plugin-sdk/provider-bridge";
import type {
  AccountCandidate,
  AccountStateStore,
  AccountStrategy,
} from "./account-state.js";
import { selectCandidatesWithWait } from "./account-state.js";
import {
  GatewayError,
  isAccountSwitchableCategory,
  streamGatewayGenerate,
} from "./gateway.js";
import type { DiscoveredModel } from "./models.js";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif"]);
export const MAX_VISION_IMAGE_BYTES = 10 * 1024 * 1024;

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export function inferImageMimeType(filePath: string): string {
  return mimeTypeFromExtension(filePath) || "image/png";
}

export async function describeImageWithVisionModel(args: {
  bytes: Buffer;
  mimeType: string;
  sourceLabel: string;
  userHint?: string;
  visionModel: DiscoveredModel;
  baseURL: string;
  http1: boolean;
  accounts: readonly AccountCandidate[];
  accountStore: AccountStateStore;
  strategy: AccountStrategy;
  signal?: AbortSignal;
}): Promise<string> {
  const selection = await selectCandidatesWithWait({
    accountStore: args.accountStore,
    accounts: args.accounts,
    strategy: args.strategy,
    modelMinimumPlan: args.visionModel.minimumPlan,
    signal: args.signal,
  });
  const { candidates } = selection;
  if (candidates.length === 0) {
    throw new Error(
      selection.allCoolingDown
        ? "All Command Code accounts are cooling down; image recognition is unavailable right now."
        : "No enabled Command Code account available for image recognition.",
    );
  }

  const dataUrl = `data:${args.mimeType};base64,${args.bytes.toString("base64")}`;
  const promptText = args.userHint?.trim()
    ? `Describe this image thoroughly for a software engineering agent. Pay special attention to: ${args.userHint.trim()}`
    : "Describe this image thoroughly for a software engineering agent: visible UI layout, text/code/errors verbatim, numbers, icons, and relevant visual details.";

  let lastErr: unknown;
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    let outputText = "";
    let emitted = false;

    try {
      for await (const ev of streamGatewayGenerate({
        apiKey: candidate.apiKey,
        baseURL: args.baseURL,
        http1: args.http1,
        cwd: process.cwd(),
        model: args.visionModel.id,
        system:
          "You are a precise vision analysis assistant. Transcribe visible text, errors, and code accurately and describe visual details objectively.",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptText },
              { type: "image", image: dataUrl, mimeType: args.mimeType },
            ],
          },
        ],
        tools: [],
        reasoningEffort: args.visionModel.efforts.includes("low") ? "low" : args.visionModel.defaultEffort,
        maxTokens: 4096,
        signal: args.signal,
      })) {
        emitted = true;
        if (ev.type === "text-delta") {
          outputText += ev.text;
        }
      }
      args.accountStore.markSuccess(candidate.fingerprint);
      const cleanText = outputText.trim() || "(Vision model returned an empty description.)";
      return `[Image analyzed via ${args.visionModel.id} for ${args.sourceLabel}]\n${cleanText}`;
    } catch (err) {
      lastErr = err;
      if (args.signal?.aborted) throw err;
      if (err instanceof GatewayError && isAccountSwitchableCategory(err.category)) {
        args.accountStore.markFailure(candidate.fingerprint, {
          category: err.category,
          message: err.message,
          retryAfterMs: err.retryAfterMs,
        });
        if (!emitted && i + 1 < candidates.length) {
          continue;
        }
      }
      throw err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error("Vision analysis failed.");
}
