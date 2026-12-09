import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Minimal, transport-limited view of one MCP server that this provider can run
 * itself: a local stdio command. HTTP (`url`) servers are reported as skipped
 * because they need a different transport than the one implemented here.
 */
export interface McpStdioServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Optional human blurb from the hub file; the protocol has no other source. */
  description?: string;
}

export interface SkippedMcpServer {
  name: string;
  reason: string;
}

export interface McpServerLoadResult {
  servers: McpStdioServerSpec[];
  skipped: SkippedMcpServer[];
  /** Hub files that contributed at least one entry, for diagnostics. */
  sources: string[];
}

interface HubEntry {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  url?: unknown;
  enabled?: unknown;
  description?: unknown;
  title?: unknown;
}

interface HubFile {
  servers?: unknown;
}

interface Candidate {
  name: string;
  entry: HubEntry;
  source: string;
}

export interface LoadMcpServersInput {
  /** Project checkout; adds `<projectDir>/.bb/mcp.json` on top of the host file. */
  projectDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

const MISSING = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function readJson(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function readServers(path: string): Record<string, HubEntry> | null {
  const parsed = readJson(path) as HubFile | null;
  if (!parsed || typeof parsed !== "object") return null;
  const servers = parsed.servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return null;
  const out: Record<string, HubEntry> = {};
  for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      out[name] = raw as HubEntry;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function readValues(path: string): Record<string, string> {
  const parsed = readJson(path);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

interface Expanded {
  text: string;
  missing: string[];
}

/**
 * `${NAME}` resolves against hub values first (mcp.local.json) and then the
 * host environment, mirroring what MCP Hub does when it renders harness files.
 */
function expand(raw: string, values: Record<string, string>, env: NodeJS.ProcessEnv): Expanded {
  const missing: string[] = [];
  const text = raw.replace(MISSING, (_match, name: string) => {
    const fromValues = values[name];
    if (fromValues !== undefined) return fromValues;
    const fromEnv = env[name];
    if (fromEnv !== undefined) return fromEnv;
    missing.push(name);
    return "";
  });
  return { text, missing };
}

function expandRecord(
  raw: Record<string, unknown>,
  values: Record<string, string>,
  env: NodeJS.ProcessEnv,
): { record: Record<string, string>; missing: string[] } {
  const record: Record<string, string> = {};
  const missing: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue;
    const expanded = expand(value, values, env);
    missing.push(...expanded.missing);
    record[key] = expanded.text;
  }
  return { record, missing };
}

/**
 * Reads the MCP Hub files this host already treats as the single source of
 * truth and turns every stdio entry into a runnable spec. Project entries win
 * over host entries with the same name, and `"enabled": false` removes a
 * server, exactly like the hub generator does.
 */
export function loadMcpServers(input: LoadMcpServersInput = {}): McpServerLoadResult {
  const env = input.env ?? process.env;
  const home = input.homeDir ?? homedir();
  const hostDir = join(home, ".bb");
  const hostFile = join(hostDir, "mcp.json");
  const hostLocal = join(hostDir, "mcp.local.json");

  const candidates = new Map<string, Candidate>();
  const sources: string[] = [];
  const values: Record<string, string> = {};

  const hostServers = readServers(hostFile);
  if (hostServers) {
    Object.assign(values, readValues(hostLocal));
    sources.push(hostFile);
    for (const [name, entry] of Object.entries(hostServers)) {
      candidates.set(name, { name, entry, source: hostFile });
    }
  }

  if (input.projectDir) {
    const projectDir = join(input.projectDir, ".bb");
    const projectFile = join(projectDir, "mcp.json");
    const projectServers = readServers(projectFile);
    if (projectServers) {
      Object.assign(values, readValues(join(projectDir, "mcp.local.json")));
      sources.push(projectFile);
      for (const [name, entry] of Object.entries(projectServers)) {
        candidates.set(name, { name, entry, source: projectFile });
      }
    }
  }

  const servers: McpStdioServerSpec[] = [];
  const skipped: SkippedMcpServer[] = [];

  for (const candidate of candidates.values()) {
    const { entry } = candidate;
    if (entry.enabled === false) {
      skipped.push({ name: candidate.name, reason: "disabled" });
      continue;
    }
    if (typeof entry.url === "string" && entry.command === undefined) {
      skipped.push({ name: candidate.name, reason: "http transport not supported" });
      continue;
    }
    if (typeof entry.command !== "string" || entry.command.trim() === "") {
      skipped.push({ name: candidate.name, reason: "missing command" });
      continue;
    }

    const command = expand(entry.command, values, env);
    const rawArgs = Array.isArray(entry.args) ? entry.args : [];
    const args: string[] = [];
    const missing: string[] = [...command.missing];
    for (const arg of rawArgs) {
      if (typeof arg !== "string") continue;
      const expanded = expand(arg, values, env);
      missing.push(...expanded.missing);
      args.push(expanded.text);
    }

    const rawEnv =
      entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? (entry.env as Record<string, unknown>)
        : {};
    const expandedEnv = expandRecord(rawEnv, values, env);
    missing.push(...expandedEnv.missing);

    if (missing.length > 0) {
      skipped.push({ name: candidate.name, reason: `unresolved ${[...new Set(missing)].join(",")}` });
      continue;
    }

    servers.push({
      name: candidate.name,
      command: command.text,
      args,
      env: expandedEnv.record,
      ...(typeof entry.description === "string"
        ? { description: entry.description }
        : typeof entry.title === "string"
          ? { description: entry.title }
          : {}),
    });
  }

  return { servers, skipped, sources };
}
