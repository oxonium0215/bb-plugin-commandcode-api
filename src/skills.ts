import { join } from "node:path";

/** One skill BB installed for this host, as reported by `skills/configure`. */
export interface ThreadSkill {
  name: string;
  description: string;
}

export interface SkillRoot {
  id: string;
  path: string;
  skills: ThreadSkill[];
}

interface ResolvedSkill {
  name: string;
  description: string;
  root: string;
}

/**
 * Whole-section budget in characters (~1.7k tokens). Real hosts run 40-60
 * skills; the tiers below trade description length for coverage before any
 * skill is dropped, and the root paths are hoisted so every listed skill keeps
 * a derivable file path.
 */
const MAX_SECTION_CHARS = 6_000;
/** Longest description first; a shorter tier is used when the budget demands it. */
const DESCRIPTION_TIERS = [220, 120, 90, 60, 0] as const;

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function clip(text: string, max: number): string {
  if (max <= 0) return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Holds the skill catalogue BB hands the provider at `skills/configure`.
 *
 * BB scans the skill roots and sends only the name and description of each
 * skill, so the prompt advertises them cheaply and the model reads
 * `<root>/<name>/SKILL.md` with `read_file` when a request actually matches.
 */
export class SkillRegistry {
  private roots: SkillRoot[] = [];

  setRoots(rawRoots: readonly unknown[]): void {
    const roots: SkillRoot[] = [];
    for (const rawRoot of rawRoots) {
      if (!rawRoot || typeof rawRoot !== "object" || Array.isArray(rawRoot)) continue;
      const root = rawRoot as Record<string, unknown>;
      const path = asString(root.path);
      if (!path) continue;
      const skills: ThreadSkill[] = [];
      if (Array.isArray(root.skills)) {
        for (const rawSkill of root.skills) {
          if (!rawSkill || typeof rawSkill !== "object" || Array.isArray(rawSkill)) continue;
          const skill = rawSkill as Record<string, unknown>;
          const name = asString(skill.name);
          if (!name) continue;
          skills.push({ name, description: asString(skill.description) ?? "" });
        }
      }
      roots.push({ id: asString(root.id) ?? path, path, skills });
    }
    this.roots = roots;
  }

  snapshot(): readonly SkillRoot[] {
    return this.roots;
  }

  /** Total number of distinct skills currently advertised. */
  count(): number {
    return this.collect().length;
  }

  private collect(): ResolvedSkill[] {
    const seen = new Set<string>();
    const out: ResolvedSkill[] = [];
    for (const root of this.roots) {
      for (const skill of root.skills) {
        if (seen.has(skill.name)) continue;
        seen.add(skill.name);
        out.push({ name: skill.name, description: skill.description, root: root.path });
      }
    }
    return out;
  }

  /** `null` when the file path is obvious from a single root. */
  private rootHeader(roots: readonly string[]): string {
    if (roots.length === 1) return `Skill files: ${join(roots[0] ?? "", "<name>", "SKILL.md")}`;
    const lines = ["Skill roots (each skill is <root>/<name>/SKILL.md):"];
    roots.forEach((root, index) => lines.push(`  r${index + 1}: ${root}`));
    return lines.join("\n");
  }

  private render(roots: readonly string[], skills: readonly ResolvedSkill[], descriptionCap: number): string {
    const rootIndex = new Map(roots.map((root, index) => [root, index + 1]));
    const marker = roots.length > 1 ? (skill: ResolvedSkill) => ` (r${rootIndex.get(skill.root) ?? 1})` : () => "";
    const lines = [
      "## Skills",
      "BB installed these skills for this thread. When a request matches one, read its SKILL.md before acting.",
      this.rootHeader(roots),
    ];
    for (const skill of skills) {
      const description = clip(skill.description, descriptionCap);
      lines.push(`- ${skill.name}${marker(skill)}${description ? `: ${description}` : ""}`);
    }
    return lines.join("\n");
  }

  /**
   * Prompt section listing the installed skills, or `""` when BB configured
   * none. Descriptions shrink before coverage does: a host with more skills than
   * the detail budget allows keeps every skill listed with a shorter blurb, and
   * only a catalogue that cannot fit even as names is truncated.
   */
  renderPromptSection(): string {
    const skills = this.collect();
    if (skills.length === 0) return "";

    const roots = [...new Set(skills.map((skill) => skill.root))];
    for (const tier of DESCRIPTION_TIERS) {
      const rendered = this.render(roots, skills, tier);
      if (rendered.length <= MAX_SECTION_CHARS) return rendered;
    }

    const lines: string[] = [
      "## Skills",
      "This host has more skills than the prompt budget. Every installed skill is named below; each file states its own description and usage, so read `<name>/SKILL.md` when a name matches the request.",
      this.rootHeader(roots),
    ];
    let used = lines.join("\n").length;
    let included = 0;
    for (const skill of skills) {
      const line = `- ${skill.name}`;
      if (used + line.length > MAX_SECTION_CHARS) break;
      lines.push(line);
      used += line.length + 1;
      included += 1;
    }
    const omitted = skills.length - included;
    if (omitted > 0) lines.push(`- (+${omitted} more, not listed)`);
    return lines.join("\n");
  }
}

export const skillRegistry = new SkillRegistry();
