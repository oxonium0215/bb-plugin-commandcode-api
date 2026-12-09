import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BridgeExecutionOptions } from "@get-bb/plugin-sdk/provider-bridge";
import { buildSystemPrompt, type LiveThreadSession } from "../src/agent.js";
import { SkillRegistry, skillRegistry } from "../src/skills.js";

function makeSession(overrides: Partial<LiveThreadSession> = {}): LiveThreadSession {
  return {
    threadId: "thread_test",
    providerThreadId: "ccapi_test",
    cwd: "C:\\work\\repo",
    options: {} as BridgeExecutionOptions,
    dynamicTools: [],
    disallowedTools: new Set<string>(),
    messages: [],
    totalUsage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    activeAbort: null,
    running: false,
    queuedSteers: [],
    discarded: false,
    ...overrides,
  };
}

describe("SkillRegistry", () => {
  it("renders nothing until BB configures skills", () => {
    const registry = new SkillRegistry();
    expect(registry.renderPromptSection()).toBe("");
    expect(registry.count()).toBe(0);
  });

  it("lists each skill with a derivable file path", () => {
    const registry = new SkillRegistry();
    registry.setRoots([
      {
        id: "root-1",
        path: "C:\\skills",
        skills: [{ name: "plugin-commands", description: "Generate BB plugin commands." }],
      },
    ]);

    const section = registry.renderPromptSection();
    expect(section).toContain("## Skills");
    expect(section).toContain(`Skill files: ${join("C:\\skills", "<name>", "SKILL.md")}`);
    expect(section).toContain("- plugin-commands: Generate BB plugin commands.");
    expect(registry.count()).toBe(1);
  });

  it("tags skills with their root when several roots are configured", () => {
    const registry = new SkillRegistry();
    registry.setRoots([
      { id: "a", path: "/skills/a", skills: [{ name: "alpha", description: "A skill." }] },
      { id: "b", path: "/skills/b", skills: [{ name: "beta", description: "B skill." }] },
    ]);

    const section = registry.renderPromptSection();
    expect(section).toContain("r1: /skills/a");
    expect(section).toContain("r2: /skills/b");
    expect(section).toContain("- alpha (r1): A skill.");
    expect(section).toContain("- beta (r2): B skill.");
  });

  it("deduplicates skills that appear in several roots", () => {
    const registry = new SkillRegistry();
    registry.setRoots([
      { id: "a", path: "/skills/a", skills: [{ name: "shared", description: "first" }] },
      { id: "b", path: "/skills/b", skills: [{ name: "shared", description: "second" }] },
    ]);

    const section = registry.renderPromptSection();
    expect(registry.count()).toBe(1);
    expect(section).toContain("first");
    expect(section).not.toContain("second");
  });

  it("ignores malformed roots and skills", () => {
    const registry = new SkillRegistry();
    registry.setRoots([
      null,
      "nope",
      { id: "no-path", skills: [{ name: "x", description: "" }] },
      { id: "ok", path: "/skills", skills: [{ description: "no name" }, { name: "kept", description: "d" }] },
    ]);

    expect(registry.count()).toBe(1);
    expect(registry.renderPromptSection()).toContain("- kept: d");
  });

  it("shrinks descriptions before it drops skills, then truncates as names", () => {
    const registry = new SkillRegistry();
    registry.setRoots([
      {
        id: "a",
        path: "/skills",
        skills: [{ name: "long", description: "x".repeat(1000) }],
      },
    ]);
    const section = registry.renderPromptSection();
    const longLine = section.split("\n").find((line) => line.startsWith("- long:"));
    expect(longLine?.endsWith("…")).toBe(true);
    expect(longLine!.length).toBeLessThan(300);

    // A catalogue too large for any description tier keeps every name.
    const many = new SkillRegistry();
    many.setRoots([
      {
        id: "many",
        path: "/skills",
        skills: Array.from({ length: 300 }, (_, index) => ({
          name: `skill-${index}`,
          description: "a description that takes some room in the prompt",
        })),
      },
    ]);
    const capped = many.renderPromptSection();
    expect(capped.length).toBeLessThan(6_100);
    expect(capped).toContain("- skill-299");

    // Beyond that it truncates, and says how many entries are missing.
    const huge = new SkillRegistry();
    huge.setRoots([
      {
        id: "huge",
        path: "/skills",
        skills: Array.from({ length: 2_000 }, (_, index) => ({
          name: `skill-${index}`,
          description: "a description that takes some room in the prompt",
        })),
      },
    ]);
    const truncated = huge.renderPromptSection();
    expect(truncated.length).toBeLessThan(7_000);
    expect(truncated).toMatch(/- \(\+\d+ more, not listed\)$/);
    // Even truncated, the section says where the file is and that it explains itself.
    expect(truncated).toContain("<name>/SKILL.md");
    expect(truncated).toContain("states its own description and usage");
  });
});

describe("buildSystemPrompt", () => {
  it("keeps the base prompt and appends BB instructions by default", () => {
    skillRegistry.setRoots([]);
    const prompt = buildSystemPrompt(
      makeSession({ options: { instructions: "Be terse." } as BridgeExecutionOptions }),
    );
    expect(prompt).toContain("running directly inside BB");
    expect(prompt).toContain("Be terse.");
    // The workspace root rides last so a new worktree only changes the tail of
    // the request prefix, which is what the provider's cache keys on.
    expect(prompt.trimEnd().endsWith("Workspace root: C:\\work\\repo")).toBe(true);
  });

  it("drops the provider base prompt when BB asks to replace instructions", () => {
    skillRegistry.setRoots([]);
    const prompt = buildSystemPrompt(
      makeSession({
        instructionMode: "replace",
        options: { instructions: "You are a wiki editor." } as BridgeExecutionOptions,
      }),
    );
    expect(prompt).not.toContain("running directly inside BB");
    expect(prompt).toContain("Workspace root: C:\\work\\repo");
    expect(prompt).toContain("You are a wiki editor.");
  });

  it("keeps the base prompt in replace mode when BB sends no instructions", () => {
    skillRegistry.setRoots([]);
    const prompt = buildSystemPrompt(makeSession({ instructionMode: "replace" }));
    expect(prompt).toContain("running directly inside BB");
  });

  it("appends the configured skills after BB instructions", () => {
    try {
      skillRegistry.setRoots([
        { id: "root", path: "C:\\skills", skills: [{ name: "demo", description: "Do demo things." }] },
      ]);
      const prompt = buildSystemPrompt(
        makeSession({ options: { instructions: "Be terse." } as BridgeExecutionOptions }),
      );
      expect(prompt.indexOf("Be terse.")).toBeLessThan(prompt.indexOf("## Skills"));
      expect(prompt).toContain("- demo: Do demo things.");
    } finally {
      skillRegistry.setRoots([]);
    }
  });
});
