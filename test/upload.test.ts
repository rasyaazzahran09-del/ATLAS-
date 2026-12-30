import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractZip, isZipFile, listZipEntries, safeEntryName } from "../src/utils/zip.ts";
import { createSkillScaffold, executeSlashCommand, uploadFileToWorkspace } from "../src/cli/commands.ts";
import { ProviderManager } from "../src/providers/registry.ts";
import { SessionStore } from "../src/session/store.ts";

/** Build a minimal stored (method 0) zip in memory. */
function buildStoredZip(files: { name: string; content: string }[]): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const u16 = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
  const u32 = (v: number): Uint8Array =>
    new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
  for (const file of files) {
    const name = enc.encode(file.name);
    const data = enc.encode(file.content);
    const crc = 0; // stored entries: readers that verify CRC would fail, ours does not
    const lfh = new Uint8Array(30);
    new Uint8Array([0x50, 0x4b, 0x03, 0x04]).forEach((b, i) => (lfh[i] = b));
    u16(20).forEach((b, i) => (lfh[4 + i] = b)); // version
    u16(0).forEach((b, i) => (lfh[6 + i] = b)); // flags
    u16(0).forEach((b, i) => (lfh[8 + i] = b)); // method: stored
    u32(crc).forEach((b, i) => (lfh[14 + i] = b));
    u32(data.length).forEach((b, i) => (lfh[18 + i] = b)); // compressed
    u32(data.length).forEach((b, i) => (lfh[22 + i] = b)); // uncompressed
    u16(name.length).forEach((b, i) => (lfh[26 + i] = b));
    u16(0).forEach((b, i) => (lfh[28 + i] = b));
    chunks.push(lfh, name, data);

    const cd = new Uint8Array(46);
    new Uint8Array([0x50, 0x4b, 0x01, 0x02]).forEach((b, i) => (cd[i] = b));
    u16(20).forEach((b, i) => (cd[4 + i] = b));
    u16(20).forEach((b, i) => (cd[6 + i] = b));
    u16(0).forEach((b, i) => (cd[8 + i] = b));
    u16(0).forEach((b, i) => (cd[10 + i] = b));
    u16(0).forEach((b, i) => (cd[12 + i] = b));
    u32(crc).forEach((b, i) => (cd[16 + i] = b));
    u32(data.length).forEach((b, i) => (cd[20 + i] = b));
    u32(data.length).forEach((b, i) => (cd[24 + i] = b));
    u16(name.length).forEach((b, i) => (cd[28 + i] = b));
    u32(offset).forEach((b, i) => (cd[42 + i] = b));
    central.push(cd, name);
    offset += lfh.length + name.length + data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  new Uint8Array([0x50, 0x4b, 0x05, 0x06]).forEach((b, i) => (eocd[i] = b));
  u16(files.length).forEach((b, i) => (eocd[8 + i] = b));
  u16(files.length).forEach((b, i) => (eocd[10 + i] = b));
  u32(cdSize).forEach((b, i) => (eocd[12 + i] = b));
  u32(offset).forEach((b, i) => (eocd[16 + i] = b));
  const all = [...chunks, ...central, eocd];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) { out.set(c, at); at += c.length; }
  return out;
}

async function deflateZipFixture(): Promise<Uint8Array> {
  // A real deflate zip produced by bun's bundled zip? Not available — use Python.
  const dir = await mkdtemp(join(tmpdir(), "atlascode-zipfix-"));
  await writeFile(join(dir, "hello.txt"), "hello atlascode");
  const proc = Bun.spawnSync(["python3", "-c", `import zipfile,os;d='${dir}';z=zipfile.ZipFile(os.path.join(d,'a.zip'),'w',zipfile.ZIP_DEFLATED);z.write(os.path.join(d,'hello.txt'),'hello.txt');z.writestr('sub/deep.txt','nested');z.close()`]);
  if (proc.exitCode !== 0) return new Uint8Array();
  return new Uint8Array(await readFile(join(dir, "a.zip")));
}

describe("zip utilities", () => {
  test("detects zip signatures", () => {
    const z = buildStoredZip([{ name: "a.txt", content: "hi" }]);
    expect(isZipFile(z)).toBe(true);
    expect(isZipFile(new TextEncoder().encode("plain text file"))).toBe(false);
  });

  test("rejects unsafe entry names", () => {
    expect(safeEntryName("../evil.txt")).toBeUndefined();
    expect(safeEntryName("/abs/path.txt")).toBeUndefined();
    expect(safeEntryName("a/../../b.txt")).toBeUndefined();
    expect(safeEntryName("C:\\evil.txt")).toBeUndefined();
    expect(safeEntryName("nested/dir/ok.txt")).toBe("nested/dir/ok.txt");
  });

  test("lists entries and extracts stored zips", async () => {
    const z = buildStoredZip([
      { name: "one.txt", content: "first" },
      { name: "dir/two.txt", content: "second" },
    ]);
    const dir = await mkdtemp(join(tmpdir(), "atlascode-zip-"));
    try {
      expect(listZipEntries(z).map((e) => e.name)).toEqual(["one.txt", "dir/two.txt"]);
      const result = await extractZip(z, dir);
      expect(result.files.map((f) => f.name).sort()).toEqual(["dir/two.txt", "one.txt"]);
      expect(await readFile(join(dir, "one.txt"), "utf8")).toBe("first");
      expect(await readFile(join(dir, "dir/two.txt"), "utf8")).toBe("second");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("extracts deflate zips produced by a real archiver", async () => {
    const z = await deflateZipFixture();
    if (!z.length) return; // python3 not available in the environment
    const dir = await mkdtemp(join(tmpdir(), "atlascode-zipdef-"));
    try {
      const result = await extractZip(z, dir);
      expect(result.files.map((f) => f.name).sort()).toEqual(["hello.txt", "sub/deep.txt"]);
      expect(await readFile(join(dir, "hello.txt"), "utf8")).toBe("hello atlascode");
      expect(await readFile(join(dir, "sub/deep.txt"), "utf8")).toBe("nested");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("upload slash command", () => {
  test("copies and extracts a zip into uploads/", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlascode-upload-"));
    try {
      const z = buildStoredZip([{ name: "inside.txt", content: "data" }]);
      await writeFile(join(dir, "project.zip"), z);
      const ctx = {
        cwd: dir,
        manager: new ProviderManager({ env: {}, instances: [], defaultProvider: "x", defaultModel: "m" }),
        store: new SessionStore(),
        state: { provider: "x", model: "m", agent: "build", yolo: true },
      };
      const result = await executeSlashCommand("/upload project.zip", ctx as never);
      expect(result.output).toContain("copied to uploads/project.zip");
      expect(result.output).toContain("extracted 1 file(s) into uploads/project/");
      const extracted = await readFile(join(dir, "uploads/project/inside.txt"), "utf8");
      expect(extracted).toBe("data");
      const listed = await executeSlashCommand("/upload list", ctx as never);
      expect(listed.output).toContain("project.zip");
      expect(listed.output).toContain("project/");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlascode-upload-"));
    try {
      const ctx = { cwd: dir, state: {} };
      const result = await executeSlashCommand("/upload nope.zip", ctx as never);
      expect(result.output).toContain("no such file");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("addskill slash command", () => {
  test("creates a SKILL.md scaffold", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlascode-skill-"));
    try {
      const skills: { name: string }[] = [];
      const ctx = { cwd: dir, state: {}, skills };
      const result = await executeSlashCommand("/addskill deploy deploy to production", ctx as never);
      expect(result.output).toContain('skill "deploy" created');
      const body = await readFile(join(dir, ".atlascode/skills/deploy/SKILL.md"), "utf8");
      expect(body).toContain("name: deploy");
      expect(body).toContain("description: deploy to production");
      expect(ctx.skills.length).toBe(1);
      expect(ctx.skills[0]!.name).toBe("deploy");
      const again = await executeSlashCommand("/addskill deploy", ctx as never);
      expect(again.output).toContain("already exists");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("createSkillScaffold rejects bad names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlascode-skill-"));
    try {
      expect(await createSkillScaffold("../escape", "", { cwd: dir })).toContain("usage:");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("apikey slash command", () => {
  test("lists providers with masked keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlascode-key-"));
    try {
      const manager = new ProviderManager({ env: {}, instances: [], defaultProvider: "zelai", defaultModel: "m" });
      const ctx = { cwd: dir, manager, store: new SessionStore(), state: { provider: "zelai", model: "m", agent: "build", yolo: true } };
      const result = await executeSlashCommand("/apikey", ctx as never);
      expect(result.output).toContain("key=");
      expect(result.output).toContain("/apikey set <provider> <key>");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
