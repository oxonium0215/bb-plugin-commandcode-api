import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { completeGatewayText } from "../../src/gateway.js";

/**
 * Opt-in live check: the summarizer rides the same gateway stream as a normal
 * turn, but with no tools. This proves the gateway accepts an empty tool list
 * and returns text, which is the one thing unit tests cannot cover.
 *
 *   SUMMARIZE_LIVE=1 npx vitest run test/manual/summarize-live.test.ts
 */
const enabled = process.env.SUMMARIZE_LIVE === "1";

function apiKey(): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(homedir(), ".commandcode", "auth.json"), "utf8")) as {
      apiKey?: string;
    };
    return typeof raw.apiKey === "string" && raw.apiKey !== "" ? raw.apiKey : null;
  } catch {
    return null;
  }
}

describe("summarizer live path", () => {
  const key = enabled ? apiKey() : null;

  it.skipIf(!key)("returns text from a tool-less completion", async () => {
    const text = await completeGatewayText({
      apiKey: key!,
      cwd: process.cwd(),
      model: "deepseek/deepseek-v4.1-flash",
      system: "Summarize in one short sentence. Reply with the sentence only.",
      messages: [
        {
          role: "user",
          content:
            "user: rename the api module\nassistant: renamed src/api.ts to src/http/client.ts and updated 4 imports\ntool bash: 12 tests passed",
        },
      ],
      maxTokens: 200,
    });

    expect(text.trim().length).toBeGreaterThan(10);
  }, 60_000);
});
