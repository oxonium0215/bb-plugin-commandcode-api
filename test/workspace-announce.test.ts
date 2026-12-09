import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  announceWorkspace,
  prepareGatewayUserMessage,
  promptInputToGatewayUserMessageAsync,
} from "../src/agent.js";
import { AccountStateStore } from "../src/account-state.js";
import type { GatewayMessage } from "../src/gateway.js";
import type { DiscoveredModel } from "../src/models.js";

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

describe("promptInputToGatewayUserMessageAsync image urls", () => {
  const stickerBytes = new Uint8Array([1, 2, 3]);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("downloads the image and sends it as an image part", async () => {
    const fetchMock = vi.fn(
      async () => new Response(stickerBytes, { status: 200, headers: { "content-type": "image/png" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const message = await promptInputToGatewayUserMessageAsync(
      [{ type: "image", url: "https://example.test/sticker.png" }],
      true,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(message.content).toEqual([
      {
        type: "image",
        image: `data:image/png;base64,${Buffer.from(stickerBytes).toString("base64")}`,
        mimeType: "image/png",
      },
    ]);
  });

  it("falls back to a text reference when the response is not an image", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );

    const message = await promptInputToGatewayUserMessageAsync(
      [{ type: "image", url: "https://example.test/page" }],
      true,
    );

    expect(message.content).toBe("\n[image url: https://example.test/page]");
  });

  it("falls back to a text reference when the download fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));

    const message = await promptInputToGatewayUserMessageAsync(
      [{ type: "image", url: "https://example.test/sticker.png" }],
      true,
    );

    expect(message.content).toBe("\n[image url: https://example.test/sticker.png]");
  });

  it("keeps the text reference when the model cannot see images", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const message = await promptInputToGatewayUserMessageAsync(
      [{ type: "image", url: "https://example.test/sticker.png" }],
      false,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(message.content).toBe("\n[image url: https://example.test/sticker.png]");
  });
});

describe("prepareGatewayUserMessage vision path for image urls", () => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const visionModel: DiscoveredModel = {
    id: "claude-haiku-5-5",
    displayName: "Claude Haiku 5.5",
    description: "",
    contextWindow: 1_000_000,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    imageInput: true,
    isDefault: false,
    minimumPlan: null,
    minimumPlanLabel: null,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("describes a downloaded image url instead of referencing it", async () => {
    // The vision completion goes through undici, not global fetch, so a real
    // server stands in for the gateway while fetch only serves the picture.
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`${JSON.stringify({ type: "text-start" })}\n`);
        res.write(`${JSON.stringify({ type: "text-delta", text: "A login form with two fields." })}\n`);
        res.write(`${JSON.stringify({ type: "text-end" })}\n`);
        res.write(`${JSON.stringify({ type: "finish", finishReason: "stop" })}\n`);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const dir = mkdtempSync(join(tmpdir(), "ccapi-vision-url-"));

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } })),
    );

    try {
      const message = await prepareGatewayUserMessage({
        input: [{ type: "image", url: "https://example.test/login.png" }],
        imageCapable: false,
        visionModel,
        baseURL: `http://127.0.0.1:${port}`,
        http1: true,
        accounts: [
          {
            id: "acct_1",
            fingerprint: "fp_1",
            label: "Key one",
            apiKey: "key_1",
            source: "env",
            enabled: true,
            order: 0,
          },
        ],
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
        strategy: "failover",
      });

      const text =
        typeof message.content === "string" ? message.content : JSON.stringify(message.content);
      expect(text).toContain("A login form with two fields.");
      expect(text).not.toContain("[image url:");
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the text reference when the vision call fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } })),
    );
    const dir = mkdtempSync(join(tmpdir(), "ccapi-vision-url-"));

    try {
      const message = await prepareGatewayUserMessage({
        input: [{ type: "image", url: "https://example.test/login.png" }],
        imageCapable: false,
        visionModel,
        // Nothing listens here, so image recognition fails and must not throw.
        baseURL: "http://127.0.0.1:1",
        http1: true,
        accounts: [],
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
        strategy: "failover",
      });

      expect(message.content).toBe("\n[image url: https://example.test/login.png]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
