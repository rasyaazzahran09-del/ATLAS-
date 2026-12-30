import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/session/store.ts";

let dir: string;
let store: SessionStore;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "atlascode-db-"));
  store = new SessionStore(dir);
});
afterAll(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("SQLite session store", () => {
  test("persists to a WAL database file and round-trips history", async () => {
    const s = store.create({ model: "openai/gpt", cwd: "/tmp/ws" });
    s.title = "parser fix";
    s.history = [
      { role: "system", content: "sys" },
      { role: "user", content: "fix the tokenizer please" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "file body" },
    ];
    await store.save(s);
    expect(existsSync(store.dbPath)).toBe(true);
    const loaded = await store.load(s.id);
    expect(loaded?.history).toEqual(s.history);
    expect(loaded?.title).toBe("parser fix");
  });

  test("rename, archive, and search", async () => {
    const s = (await store.list()).find((m) => m.title === "parser fix")!;
    expect(await store.rename(s.id, "tokenizer fix")).toBe(true);
    const found = await store.search("tokenizer");
    expect(found.map((f) => f.id)).toContain(s.id);
    expect(await store.archive(s.id)).toBe(true);
    expect((await store.list()).map((m) => m.id)).not.toContain(s.id);
    expect((await store.list({ includeArchived: true })).map((m) => m.id)).toContain(s.id);
    await store.archive(s.id, false);
  });

  test("checkpoints restore prior history", async () => {
    const s = store.create({ model: "m", cwd: "/tmp" });
    s.history = [{ role: "user", content: "v1" }];
    await store.save(s);
    const cp = await store.createCheckpoint(s.id, "v1 snapshot");
    expect(cp?.messagesCount).toBe(1);
    s.history.push({ role: "assistant", content: "v2" });
    await store.save(s);
    expect((await store.load(s.id))?.history).toHaveLength(2);
    expect(await store.restoreCheckpoint(s.id, cp!.id)).toBe(true);
    expect((await store.load(s.id))?.history).toEqual([{ role: "user", content: "v1" }]);
  });

  test("branching copies history with a parent link and divergence detection", async () => {
    const s = store.create({ model: "m", cwd: "/tmp" });
    s.title = "main line";
    s.history = [
      { role: "user", content: "shared" },
      { role: "assistant", content: "shared answer" },
    ];
    await store.save(s);
    const branched = await store.branchSession(s.id, "experiment");
    expect(branched?.parentSessionId).toBe(s.id);
    expect(branched?.history).toHaveLength(2);
    branched!.history.push({ role: "user", content: "experiment only" });
    await store.save(branched!);
    const cmp = await store.compareBranches(s.id, branched!.id);
    expect(cmp.aMessages).toBe(2);
    expect(cmp.bMessages).toBe(3);
    expect(cmp.divergedAt).toBe(2);
  });

  test("export/import round-trips a session", async () => {
    const s = store.create({ model: "m", cwd: "/tmp" });
    s.title = "exportable";
    s.history = [{ role: "user", content: "hello export" }];
    await store.save(s);
    const json = await store.exportSession(s.id);
    expect(json).toContain("exportable");
    await store.remove(s.id);
    expect(await store.load(s.id)).toBeUndefined();
    const imported = await store.importSession(json!);
    expect(imported?.id).toBe(s.id);
    expect((await store.load(s.id))?.history).toEqual(s.history);
  });

  test("imports legacy JSON session files and skips corrupt ones", async () => {
    const legacyDir = await mkdtemp(join(tmpdir(), "atlascode-legacy-sessions-"));
    const legacy = {
      id: "legacy-1", title: "old session", model: "zelai/agnes", cwd: "/tmp",
      createdAt: 1000, updatedAt: 2000,
      history: [{ role: "user", content: "from json" }],
    };
    await writeFile(join(legacyDir, "legacy-1.json"), JSON.stringify(legacy));
    await writeFile(join(legacyDir, "broken.json"), "{not json");
    const legacyStore = new SessionStore(legacyDir);
    const list = await legacyStore.list();
    expect(list.map((m) => m.id)).toContain("legacy-1");
    expect((await legacyStore.load("legacy-1"))?.history[0]?.content).toBe("from json");
    legacyStore.close();
    await rm(legacyDir, { recursive: true, force: true });
  });

  test("crash recovery marks running tasks interrupted without replaying them", async () => {
    const s = store.create({ model: "m", cwd: "/tmp" });
    s.history = [{ role: "user", content: "crash test" }];
    await store.save(s);
    const taskId = store.markTask(s.id, "turn", "running", "half-done edit");
    const report = await store.recover();
    expect(report.interruptedTasks.map((t) => t.id)).toContain(taskId);
    expect(report.message).toContain("NOT replayed");
    const second = await store.recover();
    expect(second.interruptedTasks.map((t) => t.id)).not.toContain(taskId);
  });
});
