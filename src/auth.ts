import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  fingerprintKey,
  maskApiKey,
  type AccountCandidate,
} from "./account-state.js";

export interface LocalAuthMetadata {
  present: boolean;
  label: string | null;
  keyPreview: string | null;
  fingerprint: string | null;
}

export interface AccountPoolResolution {
  accounts: AccountCandidate[];
  localAuth: LocalAuthMetadata;
}

interface AuthJsonShape {
  apiKey?: unknown;
  userName?: unknown;
  userId?: unknown;
}

interface EnvAccountItem {
  id?: unknown;
  label?: unknown;
  apiKey?: unknown;
  enabled?: unknown;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readEnv(
  envVars: Record<string, string | undefined> | undefined,
  name: string,
): string | null {
  return nonEmpty(envVars?.[name]) ?? nonEmpty(process.env[name]);
}

/**
 * The key and label `cmd login` wrote to this machine's
 * `~/.commandcode/auth.json`. `label` follows `userName` and falls back to
 * `userId`; both are null when the file is missing or carries no key.
 */
export function readLocalAuthKey(homeDir = homedir()): {
  apiKey: string | null;
  label: string | null;
} {
  const authPath = join(homeDir, ".commandcode", "auth.json");
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as AuthJsonShape;
    const apiKey = nonEmpty(parsed.apiKey);
    if (apiKey !== null) {
      const label = nonEmpty(parsed.userName) ?? nonEmpty(parsed.userId);
      return { apiKey, label };
    }
  } catch {
    // Missing or unreadable auth.json simply reports unauthenticated.
  }
  return { apiKey: null, label: null };
}

export function readLocalAuthMetadata(homeDir = homedir()): LocalAuthMetadata {
  const local = readLocalAuthKey(homeDir);
  if (!local.apiKey) {
    return { present: false, label: null, keyPreview: null, fingerprint: null };
  }
  return {
    present: true,
    label: local.label ?? "cmd login (~/.commandcode/auth.json)",
    keyPreview: maskApiKey(local.apiKey),
    fingerprint: fingerprintKey(local.apiKey),
  };
}

function parseDisabledFingerprints(raw: string | null): Set<string> {
  const disabled = new Set<string>();
  if (!raw) return disabled;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "string" && item.trim()) disabled.add(item.trim());
      }
      return disabled;
    }
  } catch {
    // Fall back to comma/whitespace splitting.
  }
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (trimmed) disabled.add(trimmed);
  }
  return disabled;
}

function parseApiKeyList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter((x) => x.length > 0);
    }
  } catch {
    // Delimiter-separated keys.
  }
  return raw
    .split(/[\r\n,;]+/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

/**
 * Resolve the ordered, deduplicated pool of Command Code accounts from:
 * 1. `COMMANDCODE_ACCOUNTS` (the shared account list contributed by server.ts)
 * 2. `COMMANDCODE_API_KEYS` / `COMMAND_CODE_API_KEYS`
 * 3. `COMMANDCODE_API_KEY` / `COMMAND_CODE_API_KEY`
 *
 * `~/.commandcode/auth.json` is deliberately not a source: it belongs to one
 * machine, and the key reaches the pool only when that machine imports it.
 * `localAuth` is still reported, because the screen has to say whether the
 * machine has a login to import.
 */
export function resolveCommandCodeAccountPool(options?: {
  envVars?: Record<string, string | undefined>;
  homeDir?: string;
  /**
   * The shared list as the server last pushed it. Used only when the env names
   * no account at all: a process that started before a key was added still has
   * the env it was given, and this is what keeps its pool current without a
   * restart.
   */
  fallbackAccounts?: ReadonlyArray<{ id: string; label: string; apiKey: string }>;
}): AccountPoolResolution {
  const envVars = options?.envVars;
  const homeDir = options?.homeDir ?? homedir();

  const localRaw = readLocalAuthKey(homeDir);
  const localAuth: LocalAuthMetadata = localRaw.apiKey
    ? {
        present: true,
        label: localRaw.label ?? "cmd login (~/.commandcode/auth.json)",
        keyPreview: maskApiKey(localRaw.apiKey),
        fingerprint: fingerprintKey(localRaw.apiKey),
      }
    : { present: false, label: null, keyPreview: null, fingerprint: null };

  const disabledFingerprints = parseDisabledFingerprints(
    readEnv(envVars, "COMMANDCODE_DISABLED_FINGERPRINTS"),
  );

  const accounts: AccountCandidate[] = [];
  const seenFingerprints = new Set<string>();

  const pushAccount = (candidate: Omit<AccountCandidate, "fingerprint" | "order">) => {
    const cleanKey = candidate.apiKey.trim();
    if (!cleanKey) return;
    const fp = fingerprintKey(cleanKey);
    if (seenFingerprints.has(fp) || disabledFingerprints.has(fp)) return;
    seenFingerprints.add(fp);
    accounts.push({
      ...candidate,
      apiKey: cleanKey,
      fingerprint: fp,
      order: accounts.length,
    });
  };

  // 1. Structured accounts JSON contributed by BB server GUI store
  const accountsJson = readEnv(envVars, "COMMANDCODE_ACCOUNTS");
  if (accountsJson) {
    try {
      const parsed = JSON.parse(accountsJson) as unknown;
      if (Array.isArray(parsed)) {
        for (let i = 0; i < parsed.length; i += 1) {
          const item = parsed[i] as EnvAccountItem | null;
          if (!item || typeof item !== "object") continue;
          const apiKey = nonEmpty(item.apiKey);
          if (!apiKey) continue;
          const fp = fingerprintKey(apiKey);
          if (item.enabled === false) {
            disabledFingerprints.add(fp);
            continue;
          }
          const label = nonEmpty(item.label) ?? `Account ${accounts.length + 1}`;
          const id = nonEmpty(item.id) ?? `gui_${fp}`;
          pushAccount({
            id,
            label,
            apiKey,
            source: "gui",
            enabled: true,
          });
        }
      }
    } catch {
      // Ignore malformed JSON and continue with remaining sources.
    }
  }

  // 2. Single primary/setting key (`COMMANDCODE_API_KEY` / `COMMAND_CODE_API_KEY`)
  for (const varName of ["COMMANDCODE_API_KEY", "COMMAND_CODE_API_KEY"]) {
    const val = readEnv(envVars, varName);
    if (val) {
      pushAccount({
        id: `env_${fingerprintKey(val)}`,
        label: "Env Key",
        apiKey: val,
        source: "env",
        enabled: true,
      });
    }
  }

  // 3. List env vars (`COMMANDCODE_API_KEYS` / `COMMAND_CODE_API_KEYS`)
  for (const varName of ["COMMANDCODE_API_KEYS", "COMMAND_CODE_API_KEYS"]) {
    const keys = parseApiKeyList(readEnv(envVars, varName));
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      pushAccount({
        id: `env_${fingerprintKey(k)}`,
        label: `Env Key #${accounts.length + 1}`,
        apiKey: k,
        source: "env",
        enabled: true,
      });
    }
  }

  // 4. The shared list the server pushed, when the env named no account at all
  if (accounts.length === 0 && options?.fallbackAccounts !== undefined) {
    for (const item of options.fallbackAccounts) {
      pushAccount({
        id: item.id,
        label: item.label,
        apiKey: item.apiKey,
        source: "gui",
        enabled: true,
      });
    }
  }

  return { accounts, localAuth };
}
