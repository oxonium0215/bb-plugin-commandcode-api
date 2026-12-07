import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GatewayMessage } from "./gateway.js";

export interface StoredThreadState {
  providerThreadId: string;
  cwd: string;
  model?: string;
  reasoningLevel?: string;
  messages: GatewayMessage[];
  totalUsage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
  };
}

function safeFileId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export class ThreadSessionStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "sessions");
    mkdirSync(this.dir, { recursive: true });
  }

  private pathFor(providerThreadId: string): string {
    return join(this.dir, `${safeFileId(providerThreadId)}.json`);
  }

  load(providerThreadId: string): StoredThreadState | null {
    try {
      const raw = readFileSync(this.pathFor(providerThreadId), "utf8");
      const parsed = JSON.parse(raw) as StoredThreadState;
      if (!parsed || !Array.isArray(parsed.messages)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  save(state: StoredThreadState): void {
    mkdirSync(this.dir, { recursive: true });
    const target = this.pathFor(state.providerThreadId);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    renameSync(tmp, target);
  }
}
