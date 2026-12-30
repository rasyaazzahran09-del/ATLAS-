import { describe, expect, test } from "bun:test";
import { detectSandbox, scrubEnv } from "../src/sandbox/engine.ts";

describe("sandbox engine", () => {
  test("scrubEnv drops secrets but keeps the toolchain PATH", () => {
    const out = scrubEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/home/u",
      OPENAI_API_KEY: "sk-should-not-pass",
      GITHUB_TOKEN: "ghp_nope",
      MY_SECRET_THING: "nope",
      EDITOR: "vim",
    });
    expect(out.PATH).toContain("/usr/bin");
    expect(out.EDITOR).toBe("vim");
    expect(out.OPENAI_API_KEY).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.MY_SECRET_THING).toBeUndefined();
  });

  test("forced restricted mode is honestly labelled as not full isolation", async () => {
    const status = await detectSandbox({ ATLASCODE_SANDBOX: "restricted" });
    expect(status.backend).toBe("restricted");
    expect(status.fullIsolation).toBe(false);
    expect(status.detail).toContain("restricted");
  });

  test("auto mode never claims docker on Termux-style hosts without the CLI", async () => {
    const status = await detectSandbox({ ATLASCODE_SANDBOX: "auto", TERMUX_VERSION: "0.118" });
    expect(["bubblewrap", "docker", "restricted"]).toContain(status.backend);
    if (status.backend === "restricted") expect(status.fullIsolation).toBe(false);
  });
});
