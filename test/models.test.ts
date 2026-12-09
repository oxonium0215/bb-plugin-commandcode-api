import type { AvailableModel } from "@get-bb/plugin-sdk/provider-bridge";
import { describe, expect, it } from "vitest";
import { SERVER_FALLBACK_MODELS } from "../src/constants.js";
import { withSelectedModel } from "../src/models.js";

function model(id: string): AvailableModel {
  return {
    id,
    model: id,
    displayName: id,
    description: `${id} description`,
    isDefault: false,
    defaultReasoningEffort: "high",
    reasoningDiscovery: "known",
    supportedReasoningEfforts: [{ reasoningEffort: "high", label: "high", description: "high" }],
  };
}

const catalog: AvailableModel[] = [model("deepseek/deepseek-v4.1-flash"), model("zai-org/glm-5.3")];

describe("withSelectedModel", () => {
  it("prepends the selected model once when the catalog lost it", () => {
    const result = withSelectedModel(catalog, "minimaxai/minimax-m2.7");

    expect(result.map((m) => m.id)).toEqual([
      "minimaxai/minimax-m2.7",
      "deepseek/deepseek-v4.1-flash",
      "zai-org/glm-5.3",
    ]);
    expect(result.filter((m) => m.id === "minimaxai/minimax-m2.7")).toHaveLength(1);
  });

  it("keeps every catalog model", () => {
    const result = withSelectedModel(catalog, "minimaxai/minimax-m2.7");
    expect(result.slice(1)).toEqual(catalog);
  });

  it("does not duplicate a model that is already listed", () => {
    const result = withSelectedModel(catalog, "zai-org/glm-5.3");
    expect(result.map((m) => m.id)).toEqual(catalog.map((m) => m.id));
  });

  it("leaves the catalog alone when nothing is selected", () => {
    expect(withSelectedModel(catalog, undefined).map((m) => m.id)).toEqual(catalog.map((m) => m.id));
    expect(withSelectedModel(catalog, "  ").map((m) => m.id)).toEqual(catalog.map((m) => m.id));
  });

  it("fills the entry from the server fallback catalog when the id is known offline", () => {
    const known = SERVER_FALLBACK_MODELS.find((m) => m.id === "deepseek/deepseek-v4-pro")!;
    const [entry] = withSelectedModel([], known.id);

    expect(entry).toMatchObject({
      id: known.id,
      model: known.id,
      displayName: known.displayName,
      description: known.description,
      defaultReasoningEffort: known.defaultReasoningEffort,
      reasoningDiscovery: "known",
    });
    expect(entry!.supportedReasoningEfforts.map((e) => e.reasoningEffort)).toEqual(
      known.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    );
  });

  it("builds the minimal entry for a model it has never heard of", () => {
    const [entry] = withSelectedModel([], "acme/mystery-1");

    expect(entry).toEqual({
      id: "acme/mystery-1",
      model: "acme/mystery-1",
      displayName: "mystery-1",
      description: "Selected model (not in the Command Code catalog)",
      isDefault: false,
      defaultReasoningEffort: "high",
      reasoningDiscovery: "known",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", label: "low", description: "low" },
        { reasoningEffort: "medium", label: "medium", description: "medium" },
        { reasoningEffort: "high", label: "high", description: "high" },
      ],
    });
  });
});
