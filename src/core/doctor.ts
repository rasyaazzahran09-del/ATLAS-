// `atlascode doctor`: environment, provider, sandbox, and storage diagnostics.
// Read-only: it never mutates the workspace (provider test only lists models).

import { access, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderManager } from "../providers/registry.ts";
import { detectSandbox, type SandboxStatus } from "../sandbox/engine.ts";
import { atlascodeHome } from "../settings.ts";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  sandbox: SandboxStatus;
  providers: { id: string; test?: string }[];
}

export async function runDoctor(input: {
  cwd: string;
  manager?: ProviderManager;
  env?: Record<string, string | undefined>;
  testProviders?: boolean;
}): Promise<DoctorReport> {
  const env = input.env ?? process.env;
  const checks: DoctorCheck[] = [];

  checks.push({
    name: "bun runtime",
    status: typeof Bun !== "undefined" ? "ok" : "fail",
    detail: typeof Bun !== "undefined" ? `Bun ${Bun.version}` : "Bun not detected — atlascode requires Bun >= 1.3",
  });

  const home = atlascodeHome(env);
  try {
    await mkdir(home, { recursive: true });
    const probe = join(home, ".doctor-write-test");
    await Bun.write(probe, "ok");
    await rm(probe, { force: true });
    checks.push({ name: "config home writable", status: "ok", detail: home });
  } catch (e) {
    checks.push({ name: "config home writable", status: "fail", detail: `${home}: ${(e as Error).message}` });
  }

  try {
    await access(join(input.cwd, ".git"));
    checks.push({ name: "git repository", status: "ok", detail: input.cwd });
  } catch {
    checks.push({ name: "git repository", status: "warn", detail: `${input.cwd} is not a git repository (git tools will report this)` });
  }

  const sandbox = await detectSandbox(env);
  checks.push({
    name: "sandbox backend",
    status: sandbox.fullIsolation ? "ok" : "warn",
    detail: `${sandbox.backend}: ${sandbox.detail}`,
  });

  const providers: DoctorReport["providers"] = [];
  if (input.manager) {
    for (const p of input.manager.listProviders()) {
      let test: string | undefined;
      if (input.testProviders) {
        const r = await input.manager.testConnection(p.id);
        test = r.ok ? `ok ${r.latencyMs}ms (${r.modelCount} models)` : `failed: ${r.message}`;
        checks.push({
          name: `provider ${p.id}`,
          status: r.ok ? "ok" : "fail",
          detail: `${p.apiType} ${p.baseUrl} key=${p.apiKeyMasked} — ${test}`,
        });
      } else {
        checks.push({
          name: `provider ${p.id}`,
          status: p.hasApiKey || !["openai", "anthropic", "gemini", "deepseek", "openrouter", "router9", "freeapi"].includes(p.id) ? "ok" : "warn",
          detail: `${p.apiType} ${p.baseUrl} key=${p.apiKeyMasked}${p.defaultModel ? ` defaultModel=${p.defaultModel}` : ""}`,
        });
      }
      providers.push({ id: p.id, test });
    }
  }

  return { checks, sandbox, providers };
}

export function formatDoctorReport(report: DoctorReport): string {
  const mark = (s: DoctorCheck["status"]) => (s === "ok" ? "[OK]  " : s === "warn" ? "[WARN]" : "[FAIL]");
  const lines = report.checks.map((c) => `${mark(c.status)} ${c.name}: ${c.detail}`);
  const fails = report.checks.filter((c) => c.status === "fail").length;
  lines.push(fails ? `\ndoctor: ${fails} failing check(s)` : `\ndoctor: no failing checks (warnings may remain)`);
  return lines.join("\n");
}
