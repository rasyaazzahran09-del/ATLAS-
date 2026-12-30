import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/config.ts";
import { ProviderManager } from "../src/providers/registry.ts";
import { SessionStore } from "../src/session/store.ts";
import { runServer } from "../src/server.ts";

let home: string;
let gateway: ReturnType<typeof Bun.serve>;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let turn = 0;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "atlascode-srv2-"));
  process.env.ATLASCODE_HOME = home;

  gateway = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname !== "/v1/chat/completions") {
        return Response.json({ data: [{ id: "m1" }] });
      }
      turn++;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (turn === 1) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"bash","arguments":"{\\\"command\\\":\\\"touch gated.txt\\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'));
          } else {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"done after approval"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });

  const manager = new ProviderManager({
    env: {},
    instances: [{ id: "openai", apiType: "openai", baseUrl: `http://127.0.0.1:${gateway.port}/v1`, apiKey: "sk-secret-7777", defaultModel: "m1" }],
    defaultProvider: "openai",
  });
  const store = new SessionStore(join(home, "sessions"));
  const config = { ...parseArgs([], {}, { onboarded: true }), port: 0, provider: "openai", model: "m1" };
  server = await runServer(config, { manager, store });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  server.stop(true);
  gateway.stop(true);
  await rm(home, { recursive: true, force: true });
});

describe("extended API surface", () => {
  test("dashboard is served at / without external assets", async () => {
    const r = await fetch(`${base}/`);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("ZEL");
    expect(html).toContain("/api/status");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://cdn");
  });

  test("openapi document describes the API", async () => {
    const spec = (await (await fetch(`${base}/openapi.json`)).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths)).toContain("/api/turn");
    expect(Object.keys(spec.paths)).toContain("/api/approvals/{id}/respond");
  });

  test("providers endpoint masks keys; agents/skills/sandbox/tools respond", async () => {
    const providers = (await (await fetch(`${base}/api/providers`)).json()) as { id: string; apiKeyMasked: string }[];
    expect(providers[0]?.apiKeyMasked).toBe("••••7777");
    expect(JSON.stringify(providers)).not.toContain("sk-secret-7777");
    const agents = (await (await fetch(`${base}/api/agents`)).json()) as { name: string }[];
    expect(agents.map((a) => a.name)).toContain("tester");
    expect((await (await fetch(`${base}/api/skills`)).json()) as unknown[]).toBeArray();
    const sandbox = (await (await fetch(`${base}/api/sandbox`)).json()) as { backend: string };
    expect(["bubblewrap", "docker", "restricted"]).toContain(sandbox.backend);
    const tools = (await (await fetch(`${base}/api/tools`)).json()) as { name: string }[];
    expect(tools.map((t) => t.name)).toContain("apply_patch");
    expect(tools.map((t) => t.name)).toContain("run_tests");
  });

  test("CORS reflects only loopback origins, never wildcard/evil origins", async () => {
    const evil = await fetch(`${base}/health`, { headers: { origin: "https://evil.example" } });
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    const local = await fetch(`${base}/health`, { headers: { origin: "http://127.0.0.1:4096" } });
    expect(local.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:4096");
  });

  test("approval gateway genuinely gates tool execution via the API", async () => {
    turn = 0;
    const turnPromise = fetch(`${base}/api/turn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "run echo" }),
    });
    // Poll until the bash tool call is parked at the gateway.
    let pending: { id: string; tool: string }[] = [];
    for (let i = 0; i < 50; i++) {
      const list = (await (await fetch(`${base}/api/approvals`)).json()) as { id: string; tool: string }[];
      if (Array.isArray(list) && list.length) { pending = list; break; }
      await Bun.sleep(100);
    }
    expect(pending).toHaveLength(1);
    expect(pending[0]?.tool).toBe("bash");
    const respond = await fetch(`${base}/api/approvals/${pending[0]!.id}/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve_once" }),
    });
    expect(respond.status).toBe(200);
    const res = await turnPromise;
    const body = (await res.json()) as { text: string; tool_calls: { tool: string; ok: boolean }[] };
    expect(body.text).toBe("done after approval");
    expect(body.tool_calls[0]).toMatchObject({ tool: "bash", ok: true });
    // Unknown approval ids are 404.
    const missing = await fetch(`${base}/api/approvals/nope/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "approve_once" }),
    });
    expect(missing.status).toBe(404);
  });

  test("session checkpoint/branch endpoints work over HTTP", async () => {
    const turnRes = await fetch(`${base}/api/turn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hello again" }),
    });
    const { session_id } = (await turnRes.json()) as { session_id: string };
    expect(session_id).toBeString();
    const cp = await fetch(`${base}/api/sessions/${session_id}/checkpoint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "api-test" }),
    });
    expect(cp.status).toBe(200);
    const branched = await fetch(`${base}/api/sessions/${session_id}/branch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "api branch" }),
    });
    const branchedBody = (await branched.json()) as { id: string; parentSessionId?: string };
    expect(branchedBody.parentSessionId).toBe(session_id);
    expect(branchedBody.id).not.toBe(session_id);
  });
});
