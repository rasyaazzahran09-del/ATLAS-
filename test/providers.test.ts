import { afterAll, describe, expect, test } from "bun:test";
import { ProviderManager } from "../src/providers/registry.ts";
import { maskKey, redactSecrets } from "../src/utils/security.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
function mock(fn: (req: Request, url: URL) => Response | Promise<Response>) {
  const s = Bun.serve({ port: 0, fetch: (req) => fn(req, new URL(req.url)) });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}
afterAll(() => servers.forEach((s) => s.stop(true)));

const sse = (chunks: string[]) =>
  new Response(chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });

describe("provider adapters (mock upstreams)", () => {
  test("openai-compatible: models, streaming text and tool calls", async () => {
    let auth = "";
    const base = mock((req, url) => {
      auth = req.headers.get("authorization") ?? "";
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "m1" }, { id: "m2" }] });
      return sse([
        JSON.stringify({ choices: [{ delta: { content: "Hi" } }] }),
        JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: "{\"path\":" } }] } }] }),
        JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"a.ts\"}" } }] }, finish_reason: "tool_calls" }] }),
      ]);
    });
    const manager = new ProviderManager({
      env: {},
      instances: [{ id: "openai", apiType: "openai", baseUrl: `${base}/v1`, apiKey: "sk-test", retries: 0 }],
      defaultProvider: "openai",
    });
    expect((await manager.listModels()).map((m) => m.id)).toEqual(["m1", "m2"]);
    const result = await manager.streamChat({
      model: "openai/m1",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read_file", description: "", parameters: { type: "object" } } }],
    });
    expect(result.content).toBe("Hi");
    expect(result.toolCalls[0]).toMatchObject({ id: "c1", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } });
    expect(auth).toBe("Bearer sk-test");
    const testResult = await manager.testConnection("openai");
    expect(testResult.ok).toBe(true);
    expect(testResult.modelCount).toBe(2);
  });

  test("anthropic: system separated, tool_use/tool_result blocks, x-api-key auth", async () => {
    let seenHeaders: Headers | undefined;
    let seenBody: Record<string, unknown> | undefined;
    const base = mock(async (req, url) => {
      seenHeaders = req.headers;
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "claude-x" }] });
      seenBody = (await req.json()) as Record<string, unknown>;
      const events = [
        { type: "message_start", message: { usage: { input_tokens: 11, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "grep", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"pattern\":\"x\"}" } },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
        { type: "message_stop" },
      ];
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const manager = new ProviderManager({
      env: {},
      instances: [{ id: "anthropic", apiType: "anthropic", baseUrl: `${base}/v1`, apiKey: "sk-ant-test", retries: 0 }],
      defaultProvider: "anthropic",
    });
    const result = await manager.streamChat({
      model: "anthropic/claude-x",
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "find x" },
        { role: "assistant", content: null, tool_calls: [{ id: "toolu_0", type: "function", function: { name: "grep", arguments: "{\"pattern\":\"y\"}" } }] },
        { role: "tool", tool_call_id: "toolu_0", content: "hit line 1" },
      ],
      tools: [{ type: "function", function: { name: "grep", description: "search", parameters: { type: "object", properties: { pattern: { type: "string" } } } } }],
    });
    expect(seenHeaders?.get("x-api-key")).toBe("sk-ant-test");
    expect(seenBody?.system).toBe("SYS");
    const msgs = seenBody?.messages as { role: string; content: { type: string }[] }[];
    expect(msgs.some((m) => m.content.some((b) => b.type === "tool_result"))).toBe(true);
    expect(msgs.some((m) => m.content.some((b) => b.type === "tool_use"))).toBe(true);
    expect(result.content).toContain("Hello");
    expect(result.toolCalls[0]).toMatchObject({ id: "toolu_1", function: { name: "grep" } });
    expect(result.usage).toMatchObject({ prompt_tokens: 11, completion_tokens: 7 });
  });

  test("gemini: streamGenerateContent URL, functionCall parts, usageMetadata", async () => {
    let seenPath = "";
    let seenKey = "";
    const base = mock((req, url) => {
      seenPath = url.pathname + url.search;
      seenKey = req.headers.get("x-goog-api-key") ?? "";
      if (url.pathname === "/v1beta/models") return Response.json({ models: [{ name: "models/gemini-2.5-flash" }] });
      return sse([
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "Yo" }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }),
        JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }] }, finishReason: "STOP" }] }),
      ]);
    });
    const manager = new ProviderManager({
      env: {},
      instances: [{ id: "gemini", apiType: "gemini", baseUrl: `${base}/v1beta`, apiKey: "AIza-test", retries: 0 }],
      defaultProvider: "gemini",
    });
    expect((await manager.listModels()).map((m) => m.id)).toEqual(["gemini-2.5-flash"]);
    const result = await manager.streamChat({
      model: "gemini/gemini-2.5-flash",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read_file", description: "", parameters: { type: "object" } } }],
    });
    expect(seenPath).toContain(":streamGenerateContent");
    expect(seenPath).toContain("alt=sse");
    expect(seenKey).toBe("AIza-test");
    expect(result.content).toBe("Yo");
    expect(result.toolCalls[0]?.function.name).toBe("read_file");
    expect(result.usage).toMatchObject({ prompt_tokens: 3, total_tokens: 5 });
  });

  test("ollama: NDJSON streaming with tool calls", async () => {
    const base = mock((req, url) => {
      if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "llama3.1" }] });
      const lines = [
        { message: { role: "assistant", content: "Hel" }, done: false },
        { message: { role: "assistant", content: "lo", tool_calls: [{ function: { name: "list_files", arguments: {} } }] }, done: true, done_reason: "stop", prompt_eval_count: 4, eval_count: 6 },
      ];
      return new Response(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { headers: { "content-type": "application/x-ndjson" } });
    });
    const manager = new ProviderManager({
      env: {},
      instances: [{ id: "ollama", apiType: "ollama", baseUrl: base, retries: 0 }],
      defaultProvider: "ollama",
    });
    expect((await manager.listModels()).map((m) => m.id)).toEqual(["llama3.1"]);
    const result = await manager.streamChat({ model: "ollama/llama3.1", messages: [{ role: "user", content: "hi" }] });
    expect(result.content).toBe("Hello");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.function.name).toBe("list_files");
    expect(result.usage).toMatchObject({ prompt_tokens: 4, completion_tokens: 6 });
  });
});

describe("fallback and circuit breaker", () => {
  test("primary 500 falls back to the next provider and announces it", async () => {
    const bad = mock(() => new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 }));
    const good = mock(() => sse([JSON.stringify({ choices: [{ delta: { content: "from fallback" }, finish_reason: "stop" }] })]));
    const manager = new ProviderManager({
      env: {},
      instances: [
        { id: "p1", apiType: "openai", baseUrl: `${bad}/v1`, apiKey: "k1", defaultModel: "m1", retries: 0 },
        { id: "p2", apiType: "openai", baseUrl: `${good}/v1`, apiKey: "k2", defaultModel: "m2", retries: 0 },
      ],
      defaultProvider: "p1",
      fallbackChain: ["p2"],
    });
    const events: { fromProvider: string; toProvider?: string }[] = [];
    const result = await manager.streamChat(
      { model: "p1/m1", messages: [{ role: "user", content: "hi" }] },
      { onProviderFallback: (info) => events.push(info) },
    );
    expect(result.content).toBe("from fallback");
    expect(events.some((e) => e.fromProvider === "p1" && e.toProvider === "p2")).toBe(true);
  });

  test("providers without tool-call support are skipped when tools are requested", async () => {
    const limited = mock(() => sse([JSON.stringify({ choices: [{ delta: { content: "should not be called" } }] })]));
    const good = mock(() => sse([JSON.stringify({ choices: [{ delta: { content: "tool-ok" } }] })]));
    const manager = new ProviderManager({
      env: {},
      instances: [
        { id: "p1", apiType: "openai", baseUrl: `${limited}/v1`, defaultModel: "text-only", toolCallingModels: ["other-model"], retries: 0 },
        { id: "p2", apiType: "openai", baseUrl: `${good}/v1`, defaultModel: "m2", retries: 0 },
      ],
      defaultProvider: "p1",
      fallbackChain: ["p2"],
    });
    const skipped: boolean[] = [];
    const result = await manager.streamChat(
      { model: "p1/text-only", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "bash", description: "", parameters: { type: "object" } } }] },
      { onProviderFallback: (info) => skipped.push(Boolean(info.skipped)) },
    );
    expect(result.content).toBe("tool-ok");
    expect(skipped).toContain(true);
  });

  test("circuit opens after repeated failures and the provider is skipped", async () => {
    const bad = mock(() => new Response("down", { status: 503 }));
    const manager = new ProviderManager({
      env: {},
      instances: [{ id: "p1", apiType: "openai", baseUrl: `${bad}/v1`, defaultModel: "m1", retries: 0 }],
      defaultProvider: "p1",
      circuitFailureThreshold: 2,
      circuitCooldownMs: 60_000,
    });
    for (let i = 0; i < 2; i++) {
      await expect(manager.streamChat({ model: "p1/m1", messages: [{ role: "user", content: "x" }] })).rejects.toThrow();
    }
    expect(manager.getProvider("p1")?.circuit).toBe("open");
    const events: string[] = [];
    await manager.streamChat(
      { model: "p1/m1", messages: [{ role: "user", content: "x" }] },
      { onProviderFallback: (info) => events.push(info.reason) },
    ).catch(() => undefined);
    expect(events.some((r) => /circuit open/.test(r))).toBe(true);
  });
});

describe("secret hygiene", () => {
  test("maskKey never reveals more than the last 4 characters", () => {
    expect(maskKey("sk-abcdefgh1234")).toBe("••••1234");
    expect(maskKey(undefined)).toBe("(none)");
    expect(maskKey("ab")).toBe("••••");
  });
  test("redactSecrets strips bearer tokens and assignments", () => {
    const out = redactSecrets("Authorization: Bearer abcdefgh12345678 api_key=supersecretvalue");
    expect(out).not.toContain("abcdefgh12345678");
    expect(out).not.toContain("supersecretvalue");
  });
  test("provider statuses expose only masked keys", () => {
    const manager = new ProviderManager({
      env: {},
      instances: [{ id: "openai", apiType: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-live-secret-9999" }],
      defaultProvider: "openai",
    });
    const status = manager.getProvider("openai")!;
    expect(status.apiKeyMasked).toBe("••••9999");
    expect(JSON.stringify(status)).not.toContain("sk-live-secret");
  });
});
