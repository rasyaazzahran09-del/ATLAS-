import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeProject, selectRelevantFiles } from "../src/context/engine.ts";
import { loadSkills, matchSkills, matchedSkillsPrompt } from "../src/skills/skills.ts";
import { executeSlashCommand } from "../src/cli/commands.ts";
import { ProviderManager } from "../src/providers/registry.ts";
import { ApprovalGateway } from "../src/approval/gateway.ts";
import { SessionStore } from "../src/session/store.ts";

let cwd: string;
let home: string;

beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "atlascode-ctx-"));
  home = await mkdtemp(join(tmpdir(), "atlascode-home-"));
  await mkdir(join(cwd, ".atlascode", "skills", "tokenizer"), { recursive: true });
  await writeFile(join(cwd, ".atlascode", "skills", "tokenizer", "SKILL.md"), `---
name: tokenizer
description: Work on the tokenizer and lexer pipeline
---
# Tokenizer skill
Always run the tokenizer tests after changes.
`);
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "package.json"), JSON.stringify({ dependencies: { react: "^19", hono: "^4" }, scripts: { test: "bun test" } }));
  await writeFile(join(cwd, "src", "parser.ts"), "export const parse = () => 1;\n");
  await writeFile(join(cwd, "src", "unrelated.ts"), "export const x = 1;\n");
});
afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe("context engine", () => {
  test("analyzeProject detects frameworks, scripts and git state", async () => {
    const a = await analyzeProject(cwd);
    expect(a.frameworks).toContain("React");
    expect(a.frameworks).toContain("Hono");
    expect(a.scripts.test).toBe("bun test");
    expect(a.languages.TypeScript).toBeGreaterThanOrEqual(2);
    expect(a.manifests).toContain("package.json");
  });

  test("selectRelevantFiles ranks query-matching files first", async () => {
    const rel = await selectRelevantFiles(cwd, "fix the parser token handling", 5);
    expect(rel.length).toBeGreaterThan(0);
    expect(rel[0]?.path).toContain("parser");
  });
});

describe("skills", () => {
  test("loads SKILL.md with front-matter and matches by prompt", async () => {
    const skills = await loadSkills({ cwd, env: { ATLASCODE_HOME: home } });
    const found = skills.find((s) => s.name === "tokenizer");
    expect(found).toBeDefined();
    expect(found?.description).toContain("tokenizer");
    expect(found?.scope).toBe("project");
    const matched = matchSkills(skills, "please debug the tokenizer pipeline");
    expect(matched.map((s) => s.name)).toContain("tokenizer");
    expect(matchSkills(skills, "unrelated cooking question")).toHaveLength(0);
    expect(matchedSkillsPrompt(matched)).toContain("Tokenizer skill");
  });
});

describe("slash commands (backed by real services)", () => {
  function setup() {
    const manager = new ProviderManager({
      env: {},
      instances: [{ id: "openai", apiType: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-secret-4242", defaultModel: "gpt-5-mini" }],
      defaultProvider: "openai",
    });
    const store = new SessionStore(join(home, "sessions"));
    const state = { provider: "openai", model: "gpt-5-mini", agent: "build", yolo: false, sessionId: undefined as string | undefined };
    return { manager, store, state };
  }

  test("/provider lists masked keys; /model switches provider/model", async () => {
    const { manager, store, state } = setup();
    const list = await executeSlashCommand("/provider", { cwd, manager, store, state });
    expect(list.output).toContain("openai");
    expect(list.output).toContain("••••4242");
    expect(list.output).not.toContain("sk-secret-4242");
    const set = await executeSlashCommand("/model openai/gpt-5", { cwd, manager, store, state });
    expect(set.output).toContain("openai/gpt-5");
    expect(state.model).toBe("gpt-5");
    store.close();
  });

  test("/skills, /agents, /init, /status return live data", async () => {
    const { manager, store, state } = setup();
    const skills = await loadSkills({ cwd, env: { ATLASCODE_HOME: home } });
    const ctx = { cwd, manager, store, state, skills };
    expect((await executeSlashCommand("/skills", ctx)).output).toContain("tokenizer");
    expect((await executeSlashCommand("/agents", ctx)).output).toContain("tester");
    expect((await executeSlashCommand("/init", ctx)).output).toContain("React");
    const status = await executeSlashCommand("/status", ctx);
    expect(status.output).toContain("provider: openai");
    expect(status.output).toContain("sandbox:");
    store.close();
  });

  test("/approval lists gateway-pending requests and /session searches the store", async () => {
    const { manager, store, state } = setup();
    const gateway = new ApprovalGateway({});
    const pendingPromise = gateway.request({
      tool: "bash", description: "bash echo hi", category: "bash", risk: "medium",
      reason: "test", command: "echo hi", agent: "build", cwd,
    });
    const ctx = { cwd, manager, store, state, gateway };
    const list = await executeSlashCommand("/approval list", ctx);
    expect(list.output).toContain("bash echo hi");
    const id = gateway.pendingRequests()[0]!.id;
    expect((await executeSlashCommand(`/approval reject ${id} not now`, ctx)).output).toContain("rejected");
    expect((await pendingPromise).feedback).toBe("not now");

    const s = store.create({ model: "m", cwd });
    s.title = "findable session";
    s.history = [{ role: "user", content: "needleword" }];
    await store.save(s);
    state.sessionId = s.id;
    const found = await executeSlashCommand("/session search needleword", ctx);
    expect(found.output).toContain(s.id);
    const renamed = await executeSlashCommand("/session rename renamed-title", ctx);
    expect(renamed.output).toContain("renamed");
    store.close();
  });
});
