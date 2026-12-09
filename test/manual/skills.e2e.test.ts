import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SkillRegistry } from "../../src/skills.js";

/**
 * Opt-in check against the skills actually installed on this host, so the
 * prompt section is measured against a real catalogue instead of a fixture.
 *
 *   SKILLS_E2E=1 npx vitest run test/manual
 */
const enabled = process.env.SKILLS_E2E === "1";
const SKILLS_ROOT = join(homedir(), ".bb", "runtime", "global-skills");

interface Found {
  name: string;
  description: string;
  root: string;
}

function walk(dir: string, depth: number, out: Found[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    let isDirectory = false;
    try {
      isDirectory = statSync(path).isDirectory();
    } catch {
      continue;
    }
    if (isDirectory) {
      if (depth < 4) walk(path, depth + 1, out);
      continue;
    }
    if (entry !== "SKILL.md") continue;
    const text = readFileSync(path, "utf8").slice(0, 4_000);
    const frontmatter = text.startsWith("---") ? text.slice(3, text.indexOf("\n---", 3)) : "";
    const name = /^name:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim() ?? path.split(/[\\/]/).slice(-2, -1)[0]!;
    const description = /^description:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim() ?? "";
    out.push({ name, description: description.replace(/\s+/g, " "), root: join(path, "..") });
  }
}

describe.skipIf(!enabled)("skills prompt section on this host", () => {
  it("keeps every installed skill listed within the budget", () => {
    const found: Found[] = [];
    walk(SKILLS_ROOT, 0, found);
    const byName = new Map(found.map((skill) => [skill.name, skill]));
    const skills = [...byName.values()];
    expect(skills.length).toBeGreaterThan(0);

    const registry = new SkillRegistry();
    registry.setRoots([
      {
        id: "host",
        path: SKILLS_ROOT,
        skills: skills.map((skill) => ({ name: skill.name, description: skill.description })),
      },
    ]);

    const section = registry.renderPromptSection();
    const listed = section.split("\n").filter((line) => line.startsWith("- ")).length;
    console.log(
      `--- ${skills.length} skills, section ${section.length} chars, ${listed} lines listed ---`,
    );
    console.log(section.slice(0, 400));

    expect(section.length).toBeLessThanOrEqual(6_000);
    expect(listed).toBe(skills.length);
  });
});
