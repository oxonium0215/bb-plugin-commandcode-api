import { describe, expect, it } from "vitest";
import { announceWorkspace } from "../src/agent.js";
import type { GatewayMessage } from "../src/gateway.js";

describe("announceWorkspace", () => {
  it("prepends the root to a plain text message", () => {
    const message: GatewayMessage = { role: "user", content: "do the thing" };
    announceWorkspace(message, "C:\\work\\repo");
    expect(message.content).toBe("Workspace root: C:\\work\\repo\n\ndo the thing");
  });

  it("prepends the root to the first text block of a multipart message", () => {
    const message: GatewayMessage = {
      role: "user",
      content: [
        { type: "text", text: "look at this" },
        { type: "image", image: "AAAA", mimeType: "image/png" },
      ],
    };
    announceWorkspace(message, "/tmp/repo");
    expect(message.content[0]).toEqual({ type: "text", text: "Workspace root: /tmp/repo\n\nlook at this" });
    expect(message.content[1]).toMatchObject({ type: "image" });
  });

  it("adds a text block when the message starts with an image", () => {
    const message: GatewayMessage = {
      role: "user",
      content: [{ type: "image", image: "AAAA", mimeType: "image/png" }],
    };
    announceWorkspace(message, "/tmp/repo");
    expect(message.content[0]).toEqual({ type: "text", text: "Workspace root: /tmp/repo" });
    expect(message.content[1]).toMatchObject({ type: "image" });
  });

  it("leaves assistant messages alone", () => {
    const message: GatewayMessage = { role: "assistant", content: [{ type: "text", text: "done" }] };
    announceWorkspace(message, "/tmp/repo");
    expect(message.content).toEqual([{ type: "text", text: "done" }]);
  });
});
