// Sandbox / process-execution engine.
//
// Honesty rule: workspace path restriction is NOT a sandbox. This module
// reports the strongest backend actually available on the host:
//   1. bubblewrap (Linux, incl. many VPS) — real filesystem+namespace isolation
//   2. docker      — only when a Docker daemon is present (never on Termux)
//   3. restricted  — scrubbed environment, timeouts, workspace cwd, command
//                    policy. Clearly labelled as *not* full isolation.
// Selection: ATLASCODE_SANDBOX=auto|bubblewrap|docker|restricted (default auto).
// Commands run via `bash -c` (not -lc) so login-profile PATH resets cannot
// silently drop the scrubbed toolchain PATH (e.g. Bun under ~/.bun/bin).

import { access } from "node:fs/promises";

export type SandboxBackend = "bubblewrap" | "docker" | "restricted";

export interface SandboxStatus {
  backend: SandboxBackend;
  available: boolean;
  detail: string;
  requested: string;
  networkBlocked: boolean;
  fullIsolation: boolean;
}

export interface RunCommandInput {
  command: string;
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Extra env allowed through the scrubber (values only, names are checked). */
  additionalEnv?: Record<string, string>;
}

export interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  backend: SandboxBackend;
  warning?: string;
}

const SECRET_ENV = /(API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)/i;
const ENV_ALLOWLIST = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "TZ",
  "SHELL", "TMPDIR", "EDITOR", "GIT_PAGER", "PAGER", "COLORTERM",
]);

/** Environment handed to sandboxed processes: allowlist + explicit extras, no secrets. */
export function scrubEnv(source: Record<string, string | undefined>, extra?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { TERM: "dumb", GIT_PAGER: "cat", PAGER: "cat" };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (ENV_ALLOWLIST.has(key) && !SECRET_ENV.test(key)) out[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (!SECRET_ENV.test(key)) out[key] = value;
  }
  out.PATH = out.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return out;
}

async function executableExists(name: string): Promise<boolean> {
  const found = Bun.which(name);
  if (found) return true;
  // Bun.which needs PATH scrubbing-free env; fall back to access checks.
  for (const dir of ["/usr/bin", "/bin", "/usr/local/bin"]) {
    try { await access(`${dir}/${name}`); return true; } catch { /* keep looking */ }
  }
  return false;
}

export function requestedSandbox(env: Record<string, string | undefined> = process.env): string {
  return (env.ATLASCODE_SANDBOX ?? "auto").toLowerCase();
}

export async function detectSandbox(env: Record<string, string | undefined> = process.env): Promise<SandboxStatus> {
  const requested = requestedSandbox(env);
  const networkBlocked = (env.ATLASCODE_SANDBOX_NETWORK ?? "").toLowerCase() === "off";
  if (requested === "restricted") {
    return { backend: "restricted", available: true, detail: "restricted mode forced via ATLASCODE_SANDBOX=restricted", requested, networkBlocked, fullIsolation: false };
  }
  if (requested === "bubblewrap" || requested === "auto") {
    if (await executableExists("bwrap")) {
      return { backend: "bubblewrap", available: true, detail: "bubblewrap namespaces (filesystem + pid; network per policy)", requested, networkBlocked, fullIsolation: true };
    }
    if (requested === "bubblewrap") {
      return { backend: "restricted", available: true, detail: "bubblewrap requested but bwrap not found; falling back to restricted mode", requested, networkBlocked, fullIsolation: false };
    }
  }
  if (requested === "docker" || requested === "auto") {
    if (await executableExists("docker")) {
      return { backend: "docker", available: true, detail: "docker container execution (daemon assumed reachable)", requested, networkBlocked, fullIsolation: true };
    }
    if (requested === "docker") {
      return { backend: "restricted", available: true, detail: "docker requested but the docker CLI was not found; falling back to restricted mode (expected on Android Termux)", requested, networkBlocked, fullIsolation: false };
    }
  }
  const detail = process.platform === "android" || (env.TERMUX_VERSION ? true : false)
    ? "no bubblewrap/docker on this Android Termux host; restricted execution only (workspace confinement + command policy + env scrubbing, NOT full isolation)"
    : "no bubblewrap/docker available; restricted execution only (workspace confinement + command policy + env scrubbing, NOT full isolation)";
  return { backend: "restricted", available: true, detail, requested, networkBlocked, fullIsolation: false };
}

function bubblewrapArgv(command: string, cwd: string, networkBlocked: boolean): string[] {
  const argv = [
    "bwrap",
    "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/etc", "/etc",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--bind", cwd, cwd,
    "--chdir", cwd,
    "--unshare-pid",
    "--die-with-parent",
  ];
  if (networkBlocked) argv.push("--unshare-net");
  argv.push("bash", "-c", command);
  return argv;
}

function dockerArgv(command: string, cwd: string, envExtra: Record<string, string>): string[] {
  const image = process.env.ATLASCODE_SANDBOX_IMAGE ?? "debian:bookworm-slim";
  const argv = ["docker", "run", "--rm", "-i", "--network", (process.env.ATLASCODE_SANDBOX_NETWORK ?? "").toLowerCase() === "off" ? "none" : "default"];
  for (const [k, v] of Object.entries(envExtra)) argv.push("-e", `${k}=${v}`);
  argv.push("-v", `${cwd}:${cwd}`, "-w", cwd, image, "bash", "-c", command);
  return argv;
}

let cachedStatus: SandboxStatus | undefined;
export async function sandboxStatus(refresh = false): Promise<SandboxStatus> {
  if (!refresh && cachedStatus) return cachedStatus;
  cachedStatus = await detectSandbox();
  return cachedStatus;
}

export async function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  const status = await sandboxStatus();
  const timeoutMs = input.timeoutMs ?? 120_000;
  const env = scrubEnv(process.env as Record<string, string | undefined>, input.additionalEnv);
  let argv: string[];
  let warning: string | undefined;
  if (status.backend === "bubblewrap") {
    argv = bubblewrapArgv(input.command, input.cwd, status.networkBlocked);
  } else if (status.backend === "docker") {
    argv = dockerArgv(input.command, input.cwd, env);
  } else {
    argv = ["bash", "-c", input.command];
    warning = "restricted execution: no OS sandbox available (not full isolation)";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const proc = Bun.spawn(argv, {
      cwd: input.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal: controller.signal,
      env: status.backend === "docker" ? scrubEnv(process.env as Record<string, string | undefined>) : env,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const timedOut = controller.signal.aborted && !input.signal?.aborted;
    return { stdout, stderr, exitCode: code, timedOut, backend: status.backend, warning };
  } catch (error) {
    if (controller.signal.aborted) {
      return { stdout: "", stderr: "", exitCode: -1, timedOut: true, backend: status.backend, warning };
    }
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}
