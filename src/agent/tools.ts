import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import type { ToolDefinition } from "../api/types.ts";
import { classifyCommand } from "../permissions/engine.ts";
import { runCommand } from "../sandbox/engine.ts";
import { redactSecrets } from "../utils/security.ts";

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  /** Skills available to the use_skill tool (set by index/server wiring). */
  skills?: { name: string; description: string; body: string; references: string[]; scripts: string[]; dir: string }[];
  sessionId?: string;
}

export interface ToolResult {
  ok: boolean;
  output: string;
}

export interface Tool {
  name: string;
  readOnly: boolean;
  definition: ToolDefinition;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

const MAX_TOOL_OUTPUT = 30_000;
const SHELL_TIMEOUT_MS = 120_000;

function clip(text: string, max = MAX_TOOL_OUTPUT): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n…[${text.length - max} characters clipped]…\n${text.slice(-half)}`;
}

function realpathOf(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/**
 * Workspace confinement with symlink resolution: the *real* path (after
 * resolving symlinks of the target or its nearest existing ancestor) must
 * stay inside the real workspace root. This blocks both `../` traversal and
 * symlink escapes. Note: this is confinement, not an OS sandbox.
 */
function safePath(cwd: string, path: string): string {
  const root = realpathOf(resolve(cwd));
  const target = resolve(root, path);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`path escapes the workspace: ${path}`);
  }
  // Resolve symlinks on the deepest existing ancestor, then re-check.
  let probe = target;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = realpathOf(probe);
  if (realProbe !== root && !realProbe.startsWith(root + sep)) {
    throw new Error(`path escapes the workspace through a symbolic link: ${path}`);
  }
  return target;
}

function str(args: Record<string, unknown>, key: string, fallback?: string): string {
  const value = args[key];
  if (typeof value === "string") return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing string argument "${key}"`);
}

function num(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

const bashTool: Tool = {
  name: "bash",
  readOnly: false,
  definition: {
    type: "function",
    function: {
      name: "bash",
      description:
        "Run a shell command in the workspace (through the sandbox/policy engine) and return combined stdout/stderr. Blocked commands (e.g. rm -rf /, mkfs, shutdown) are refused. Use it to build, test, search, and inspect the repository.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command to run." },
          timeout_ms: { type: "number", description: "Optional timeout in milliseconds (default 120000)." },
        },
        required: ["command"],
      },
    },
  },
  async execute(args, ctx) {
    const command = str(args, "command");
    const classification = classifyCommand(command);
    if (classification.level === "blocked") {
      return { ok: false, output: `blocked by command policy: ${classification.reason}. This command is refused even with approval; choose a safer alternative.` };
    }
    const timeout = Math.min(num(args, "timeout_ms", SHELL_TIMEOUT_MS), 600_000);
    const result = await runCommand({ command, cwd: ctx.cwd, timeoutMs: timeout, signal: ctx.signal });
    const combined = [result.stdout, result.stderr].filter((s) => s.length > 0).join("\n");
    const status = result.timedOut ? `\n[timed out after ${timeout}ms]` : result.exitCode === 0 ? "" : `\n[exit code ${result.exitCode}]`;
    return { ok: result.exitCode === 0 && !result.timedOut, output: clip(redactSecrets((combined.trimEnd() + status) || "(no output)")) };
  },
};

const readFileTool: Tool = {
  name: "read_file",
  readOnly: true,
  definition: {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file from the workspace, optionally a line range. Output is 1-indexed by line number.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the workspace." },
          offset: { type: "number", description: "First line to return (1-indexed)." },
          limit: { type: "number", description: "Maximum number of lines to return (default 2000)." },
        },
        required: ["path"],
      },
    },
  },
  async execute(args, ctx) {
    const path = safePath(ctx.cwd, str(args, "path"));
    const info = await stat(path);
    if (info.isDirectory()) throw new Error(`${args.path} is a directory; use list_files`);
    const text = await readFile(path, "utf8");
    const offset = Math.max(1, num(args, "offset", 1));
    const limit = Math.max(1, num(args, "limit", 2000));
    const lines = text.split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const numbered = slice.map((line, i) => `${offset + i}\t${line}`).join("\n");
    const more = offset - 1 + slice.length < lines.length ? `\n[… ${lines.length - (offset - 1 + slice.length)} more lines]` : "";
    return { ok: true, output: clip(numbered + more) };
  },
};

const writeFileTool: Tool = {
  name: "write_file",
  readOnly: false,
  definition: {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file in the workspace with the given content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the workspace." },
          content: { type: "string", description: "Full new file content." },
        },
        required: ["path", "content"],
      },
    },
  },
  async execute(args, ctx) {
    const path = safePath(ctx.cwd, str(args, "path"));
    const content = str(args, "content");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
    return { ok: true, output: `wrote ${content.length} bytes to ${relative(ctx.cwd, path) || path}` };
  },
};

const editFileTool: Tool = {
  name: "edit_file",
  readOnly: false,
  definition: {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace an exact string in a file. old_string must appear exactly once unless replace_all is true.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the workspace." },
          old_string: { type: "string", description: "Exact text to replace." },
          new_string: { type: "string", description: "Replacement text." },
          replace_all: { type: "boolean", description: "Replace every occurrence." },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  async execute(args, ctx) {
    const path = safePath(ctx.cwd, str(args, "path"));
    const oldString = str(args, "old_string");
    const newString = str(args, "new_string");
    if (oldString === newString) throw new Error("old_string and new_string are identical");
    const text = await readFile(path, "utf8");
    const count = text.split(oldString).length - 1;
    if (count === 0) throw new Error("old_string was not found in the file");
    const replaceAll = args.replace_all === true;
    if (count > 1 && !replaceAll) {
      throw new Error(`old_string appears ${count} times; provide more context or set replace_all`);
    }
    const updated = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, newString);
    await writeFile(path, updated, "utf8");
    return { ok: true, output: `replaced ${replaceAll ? count : 1} occurrence(s) in ${relative(ctx.cwd, path)}` };
  },
};

const listFilesTool: Tool = {
  name: "list_files",
  readOnly: true,
  definition: {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and directories under a workspace path (skips .git and node_modules).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory relative to the workspace (default '.')." },
          depth: { type: "number", description: "Recursion depth (default 2, max 6)." },
        },
        required: [],
      },
    },
  },
  async execute(args, ctx) {
    const root = safePath(ctx.cwd, str(args, "path", "."));
    const depth = Math.min(Math.max(1, num(args, "depth", 2)), 6);
    const entries: string[] = [];
    const walk = async (dir: string, level: number): Promise<void> => {
      if (entries.length >= 500) return;
      const names = await readdir(dir, { withFileTypes: true });
      names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of names) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const full = resolve(dir, entry.name);
        const shown = relative(ctx.cwd, full) + (entry.isDirectory() ? "/" : "");
        entries.push(shown);
        if (entry.isDirectory() && level < depth) await walk(full, level + 1);
        if (entries.length >= 500) return;
      }
    };
    await walk(root, 1);
    const more = entries.length >= 500 ? "\n[… list truncated at 500 entries]" : "";
    return { ok: true, output: clip(entries.join("\n") + more) };
  },
};

const taskTool: Tool = {
  name: "task",
  readOnly: false,
  definition: {
    type: "function",
    function: {
      name: "task",
      description:
        "Launch a sub-agent with its own context to handle one self-contained job, and return its final answer. Use it for broad searches or independent work you do not want in your own context.",
      parameters: {
        type: "object",
        properties: {
          description: { type: "string", description: "Short (3-5 word) label for the job." },
          prompt: { type: "string", description: "The complete instruction for the sub-agent, including all context it needs." },
          subagent_type: {
            type: "string",
            enum: ["general", "explore", "planner", "coder", "researcher", "explorer", "debugger", "tester", "reviewer", "documentation"],
            description:
              "general: all tools (may edit and run commands). explore: read-only investigation.",
          },
        },
        required: ["description", "prompt"],
      },
    },
  },
  async execute() {
    return { ok: false, output: "the task tool can only run inside the agent loop" };
  },
};


const globTool: Tool = {
  name: "glob",
  readOnly: true,
  definition: {
    type: "function",
    function: {
      name: "glob",
      description:
        'Find files by glob pattern, e.g. "**/*.ts" or "src/**/*.{ts,tsx}". Returns up to 200 paths.',
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern to match files against." },
          path: { type: "string", description: "Directory to search from (default: workspace root)." },
        },
        required: ["pattern"],
      },
    },
  },
  async execute(args, ctx) {
    const pattern = str(args, "pattern");
    const root = safePath(ctx.cwd, str(args, "path", "."));
    const glob = new Bun.Glob(pattern);
    const files: string[] = [];
    for await (const file of glob.scan({ cwd: root, onlyFiles: true, dot: false })) {
      if (file.split("/").some((part) => part === "node_modules" || part === ".git")) continue;
      files.push(relative(ctx.cwd, resolve(root, file)));
      if (files.length >= 200) break;
    }
    files.sort();
    return { ok: true, output: files.length ? files.join("\n") : "no files match" };
  },
};

const grepTool: Tool = {
  name: "grep",
  readOnly: true,
  definition: {
    type: "function",
    function: {
      name: "grep",
      description:
        "Search file contents with a regular expression. Returns matching lines as path:line: text (up to 200).",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search for." },
          path: { type: "string", description: "File or directory to search (default: workspace root)." },
          include: { type: "string", description: 'Only search files matching this glob, e.g. "*.ts".' },
          ignore_case: { type: "boolean", description: "Case-insensitive match." },
        },
        required: ["pattern"],
      },
    },
  },
  async execute(args, ctx) {
    const source = str(args, "pattern");
    let regex: RegExp;
    try {
      regex = new RegExp(source, args.ignore_case === true ? "i" : undefined);
    } catch (error) {
      throw new Error(`invalid regular expression: ${(error as Error).message}`);
    }
    const root = safePath(ctx.cwd, str(args, "path", "."));
    const include = typeof args.include === "string" ? new Bun.Glob(args.include) : undefined;
    const matches: string[] = [];
    const MAX_MATCHES = 200;
    const MAX_FILE_BYTES = 1_000_000;

    const searchFile = async (file: string): Promise<void> => {
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size > MAX_FILE_BYTES) return;
      const shown = relative(ctx.cwd, file) || file;
      if (include && !include.match(shown) && !include.match(file.split("/").pop() ?? "")) return;
      const text = await readFile(file, "utf8").catch(() => undefined);
      if (text === undefined || text.includes("\u0000")) return;
      text.split("\n").forEach((line, index) => {
        if (matches.length >= MAX_MATCHES) return;
        if (!regex.test(line)) return;
        matches.push(`${shown}:${index + 1}: ${line.trim().slice(0, 300)}`);
      });
    };

    const info = await stat(root);
    if (info.isFile()) {
      await searchFile(root);
    } else {
      const walk = async (dir: string): Promise<void> => {
        if (matches.length >= MAX_MATCHES) return;
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (matches.length >= MAX_MATCHES) return;
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          const full = resolve(dir, entry.name);
          if (entry.isDirectory()) await walk(full);
          else await searchFile(full);
        }
      };
      await walk(root);
    }
    return { ok: true, output: matches.length ? matches.join("\n") : "no matches" };
  },
};

const multiEditTool: Tool = {
  name: "multiedit",
  readOnly: false,
  definition: {
    type: "function",
    function: {
      name: "multiedit",
      description:
        "Apply several exact-string replacements to one file in order. The file is written only if every edit succeeds.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to the workspace." },
          edits: {
            type: "array",
            description: "Edits applied in order.",
            items: {
              type: "object",
              properties: {
                old_string: { type: "string" },
                new_string: { type: "string" },
                replace_all: { type: "boolean" },
              },
              required: ["old_string", "new_string"],
            },
          },
        },
        required: ["path", "edits"],
      },
    },
  },
  async execute(args, ctx) {
    const path = safePath(ctx.cwd, str(args, "path"));
    const edits = args.edits;
    if (!Array.isArray(edits) || edits.length === 0) {
      throw new Error('"edits" must be a non-empty array');
    }
    let text = await readFile(path, "utf8");
    edits.forEach((raw, index) => {
      if (typeof raw !== "object" || raw === null) throw new Error(`edit ${index + 1} is not an object`);
      const edit = raw as Record<string, unknown>;
      const oldString = str(edit, "old_string");
      const newString = str(edit, "new_string");
      const count = text.split(oldString).length - 1;
      if (count === 0) throw new Error(`edit ${index + 1}: old_string was not found`);
      if (count > 1 && edit.replace_all !== true) {
        throw new Error(`edit ${index + 1}: old_string appears ${count} times`);
      }
      text = edit.replace_all === true ? text.split(oldString).join(newString) : text.replace(oldString, newString);
    });
    await writeFile(path, text, "utf8");
    return { ok: true, output: `applied ${edits.length} edit(s) to ${relative(ctx.cwd, path)}` };
  },
};

const webFetchTool: Tool = {
  name: "webfetch",
  readOnly: false,
  definition: {
    type: "function",
    function: {
      name: "webfetch",
      description: "Fetch a URL over HTTP(S) and return its body as text (up to 50 KB).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "The http:// or https:// URL to fetch." },
        },
        required: ["url"],
      },
    },
  },
  async execute(args, ctx) {
    const url = str(args, "url");
    if (!/^https?:\/\//i.test(url)) throw new Error("url must start with http:// or https://");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const onAbort = (): void => controller.abort();
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { "user-agent": "atlascode/0.1", accept: "text/html,application/json,text/plain,*/*" },
      });
      const body = await response.text();
      const clipped = body.length > 50_000 ? `${body.slice(0, 50_000)}\n…[truncated]` : body;
      return { ok: response.ok, output: `HTTP ${response.status} ${response.statusText}\n${clipped}` };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  },
};

// ---------------------------------------------------------------------------
// Extended built-in tools: file lifecycle, patches, git, verification, skills.
// ---------------------------------------------------------------------------

async function runGit(args: string[], ctx: ToolContext, timeoutMs = 60_000): Promise<{ ok: boolean; output: string }> {
  const command = ["git", ...args].map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(" ");
  const result = await runCommand({ command, cwd: ctx.cwd, timeoutMs, signal: ctx.signal });
  const combined = [result.stdout, result.stderr].filter(Boolean).join("\n").trimEnd();
  return { ok: result.exitCode === 0, output: clip(redactSecrets(combined + (result.exitCode === 0 ? "" : `\n[exit ${result.exitCode}]`) || "(no output)")) };
}

function def(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}

const deleteFileTool: Tool = {
  name: "delete_file",
  readOnly: false,
  definition: def("delete_file", "Delete a file or directory inside the workspace. Deleting the workspace root itself is refused.", {
    path: { type: "string", description: "Path relative to the workspace." },
    recursive: { type: "boolean", description: "Required to delete a non-empty directory (default false)." },
  }, ["path"]),
  async execute(args, ctx) {
    const path = safePath(ctx.cwd, str(args, "path"));
    if (resolve(path) === resolve(ctx.cwd)) throw new Error("refusing to delete the workspace root");
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new Error(`path does not exist: ${args.path}`);
    if (info.isDirectory() && args.recursive !== true) throw new Error(`${args.path} is a directory; pass recursive=true to delete it`);
    await rm(path, { recursive: info.isDirectory(), force: false });
    return { ok: true, output: `deleted ${relative(ctx.cwd, path)}` };
  },
};

const createDirectoryTool: Tool = {
  name: "create_directory",
  readOnly: false,
  definition: def("create_directory", "Create a directory (and parents) inside the workspace.", {
    path: { type: "string", description: "Directory path relative to the workspace." },
  }, ["path"]),
  async execute(args, ctx) {
    const path = safePath(ctx.cwd, str(args, "path"));
    await mkdir(path, { recursive: true });
    return { ok: true, output: `created directory ${relative(ctx.cwd, path) || "."}` };
  },
};

const applyPatchTool: Tool = {
  name: "apply_patch",
  readOnly: false,
  definition: def("apply_patch", "Apply a unified diff patch (---/+++ headers with @@ hunks) to files in the workspace. Context lines must match exactly.", {
    patch: { type: "string", description: "The unified diff text." },
  }, ["patch"]),
  async execute(args, ctx) {
    const patch = str(args, "patch");
    const files = parseUnifiedDiff(patch);
    if (files.length === 0) throw new Error("no file hunks found in patch (expected ---/+++ headers)");
    const results: string[] = [];
    for (const file of files) {
      const target = safePath(ctx.cwd, file.path);
      let text = "";
      try {
        text = await readFile(target, "utf8");
      } catch {
        const onlyAdditions = file.hunks.every((h) => h.lines.every((l) => !l.startsWith(" ") && !l.startsWith("-")));
        if (!file.isNew && !onlyAdditions) throw new Error(`cannot patch missing file: ${file.path}`);
      }
      const updated = applyHunks(text, file, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, updated, "utf8");
      results.push(`${file.isNew ? "created" : "patched"} ${file.path} (${file.hunks.length} hunk(s))`);
    }
    return { ok: true, output: results.join("\n") };
  },
};

interface PatchHunk { header: string; lines: string[] }
interface PatchFile { path: string; isNew: boolean; hunks: PatchHunk[] }

function parseUnifiedDiff(patch: string): PatchFile[] {
  const lines = patch.split("\n");
  const files: PatchFile[] = [];
  let current: PatchFile | undefined;
  let hunk: PatchHunk | undefined;
  const cleanPath = (raw: string) => raw.trim().split("\t")[0]!.replace(/^["']|["']$/g, "").replace(/^[ab]\//, "");
  for (const line of lines) {
    if (line.startsWith("--- ")) {
      current = { path: "", isNew: false, hunks: [] };
      files.push(current);
      const p = cleanPath(line.slice(4));
      if (p === "/dev/null") current.isNew = true;
      current.path = p;
      hunk = undefined;
      continue;
    }
    if (line.startsWith("+++ ") && current) {
      const p = cleanPath(line.slice(4));
      if (p !== "/dev/null") current.path = p;
      continue;
    }
    if (line.startsWith("@@") && current) {
      hunk = { header: line, lines: [] };
      current.hunks.push(hunk);
      continue;
    }
    if (hunk && (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-") || line.startsWith("\\"))) {
      hunk.lines.push(line);
    }
  }
  return files.filter((f) => f.path && f.path !== "/dev/null" && f.hunks.length > 0);
}

function applyHunks(original: string, file: PatchFile, displayPath: string): string {
  let lines = original.length ? original.split("\n") : [];
  if (lines.at(-1) === "") lines = lines.slice(0, -1);
  for (const hunk of file.hunks) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk.header);
    if (!m) throw new Error(`malformed hunk header in patch for ${displayPath}: ${hunk.header}`);
    const oldStart = Number.parseInt(m[1]!, 10);
    const expected: string[] = [];
    const replacement: string[] = [];
    for (const line of hunk.lines) {
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      const tag = line[0];
      const content = line.slice(1);
      if (tag === " ") { expected.push(content); replacement.push(content); }
      else if (tag === "-") expected.push(content);
      else if (tag === "+") replacement.push(content);
    }
    let idx = oldStart - 1;
    if (idx < 0) idx = 0;
    if (expected.length > 0) {
      const matches = (pos: number) => expected.every((exp, i) => lines[pos + i] === exp);
      if (!matches(idx)) {
        // Search nearby (patch fuzzing limited to +-20 lines).
        let found = -1;
        for (let d = 1; d <= 20 && found === -1; d++) {
          if (matches(idx - d)) found = idx - d;
          else if (matches(idx + d)) found = idx + d;
        }
        if (found === -1) throw new Error(`patch hunk does not apply to ${displayPath} at line ${oldStart}: ${hunk.header}`);
        idx = found;
      }
    }
    lines = [...lines.slice(0, idx), ...replacement, ...lines.slice(idx + expected.length)];
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

const gitStatusTool: Tool = {
  name: "git_status", readOnly: true,
  definition: def("git_status", "Show git working-tree status (porcelain) and current branch.", {}),
  async execute(_args, ctx) {
    const branch = await runCommand({ command: "git rev-parse --abbrev-ref HEAD", cwd: ctx.cwd, timeoutMs: 15_000, signal: ctx.signal });
    const status = await runGit(["status", "--porcelain", "--branch"], ctx);
    const head = branch.exitCode === 0 ? branch.stdout.trim() : "not a git repository";
    return { ok: true, output: clip(`branch: ${head}\n${status.output}`) };
  },
};

const gitDiffTool: Tool = {
  name: "git_diff", readOnly: true,
  definition: def("git_diff", "Show the git diff (unstaged, staged, or against a ref).", {
    staged: { type: "boolean" },
    ref: { type: "string", description: "Base ref to diff against (default HEAD)." },
    paths: { type: "array", items: { type: "string" } },
  }),
  async execute(args, ctx) {
    const argv = ["diff"];
    if (args.staged === true) argv.push("--cached");
    if (typeof args.ref === "string" && /^[\w./-]+$/.test(args.ref)) argv.push(args.ref);
    if (Array.isArray(args.paths)) for (const p of args.paths) if (typeof p === "string") argv.push("--", p);
    const r = await runGit(argv, ctx);
    return { ok: r.ok, output: r.output || "(no diff)" };
  },
};

const gitLogTool: Tool = {
  name: "git_log", readOnly: true,
  definition: def("git_log", "Show recent git commits.", {
    limit: { type: "number", description: "Max commits (default 20)." },
  }),
  async execute(args, ctx) {
    const limit = Math.min(Math.max(1, Math.round(num(args, "limit", 20))), 200);
    return runGit(["log", `--oneline`, `-${limit}`], ctx);
  },
};

const gitBranchTool: Tool = {
  name: "git_branch", readOnly: false,
  definition: def("git_branch", "List branches, or create one when `create` is given. Switching branches is done via bash git_switch semantics — this tool never switches implicitly.", {
    create: { type: "string", description: "Branch name to create (does not switch)." },
  }),
  async execute(args, ctx) {
    if (typeof args.create === "string" && args.create.trim()) {
      if (!/^[\w./-]+$/.test(args.create.trim())) throw new Error("invalid branch name");
      return runGit(["branch", args.create.trim()], ctx);
    }
    return runGit(["branch", "--list"], ctx);
  },
};

const gitCommitTool: Tool = {
  name: "git_commit", readOnly: false,
  definition: def("git_commit", "Stage the given files (or all changes) and create a commit. Requires approval as a git-state-changing operation.", {
    message: { type: "string" },
    files: { type: "array", items: { type: "string" }, description: "Files to stage (default: all)." },
    all: { type: "boolean", description: "Stage all changes with git add -A (default true when files omitted)." },
  }, ["message"]),
  async execute(args, ctx) {
    const message = str(args, "message");
    if (Array.isArray(args.files) && args.files.length > 0) {
      for (const f of args.files) if (typeof f === "string") safePath(ctx.cwd, f);
      const add = await runGit(["add", "--", ...(args.files.filter((f) => typeof f === "string") as string[])], ctx);
      if (!add.ok) return add;
    } else {
      const add = await runGit(["add", "-A"], ctx);
      if (!add.ok) return add;
    }
    return runGit(["commit", "-m", message], ctx);
  },
};

const runTestsTool: Tool = {
  name: "run_tests", readOnly: false,
  definition: def("run_tests", "Detect and run the project test suite (bun/npm test script, pytest, go test, cargo test). Reports the command used and combined output.", {
    timeout_ms: { type: "number" },
  }),
  async execute(args, ctx) {
    const fs = await detectTestCommand(ctx.cwd);
    if (!fs) return { ok: false, output: "no test command detected (looked for package.json test script / bun test files, pytest, go test, cargo test). Use bash to run tests manually." };
    const result = await runCommand({ command: fs, cwd: ctx.cwd, timeoutMs: Math.min(num(args, "timeout_ms", 300_000), 900_000), signal: ctx.signal });
    const combined = [result.stdout, result.stderr].filter(Boolean).join("\n");
    const tail = combined.length > 20_000 ? `${combined.slice(0, 10_000)}\n…[clipped]…\n${combined.slice(-9_000)}` : combined;
    return { ok: result.exitCode === 0, output: clip(redactSecrets(`$ ${fs}\n${tail.trimEnd()}${result.timedOut ? "\n[timed out]" : `\n[exit ${result.exitCode}]`}`)) };
  },
};

async function detectTestCommand(cwd: string): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(await readFile(resolve(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    if (pkg.scripts?.test) {
      const hasBunLock = existsSync(resolve(cwd, "bun.lock")) || existsSync(resolve(cwd, "bun.lockb"));
      return hasBunLock ? "bun run test" : "npm test";
    }
  } catch { /* no package.json */ }
  if (existsSync(resolve(cwd, "pyproject.toml")) || existsSync(resolve(cwd, "pytest.ini"))) return "python3 -m pytest -q";
  if (existsSync(resolve(cwd, "go.mod"))) return "go test ./...";
  if (existsSync(resolve(cwd, "Cargo.toml"))) return "cargo test";
  // Bun glob for test files
  try {
    const glob = new Bun.Glob("test/**/*.{test,spec}.{ts,js}");
    for await (const _f of glob.scan({ cwd, onlyFiles: true })) return "bun test";
  } catch { /* ignore */ }
  return undefined;
}

const diagnosticsTool: Tool = {
  name: "diagnostics", readOnly: false,
  definition: def("diagnostics", "Run project diagnostics: TypeScript typecheck when tsconfig.json exists, otherwise a syntax/build probe. Returns compiler output.", {
    timeout_ms: { type: "number" },
  }),
  async execute(args, ctx) {
    const timeoutMs = Math.min(num(args, "timeout_ms", 180_000), 600_000);
    let command: string;
    if (existsSync(resolve(ctx.cwd, "tsconfig.json"))) command = existsSync(resolve(ctx.cwd, "node_modules", ".bin", "tsc")) ? "./node_modules/.bin/tsc --noEmit" : "bunx tsc --noEmit";
    else if (existsSync(resolve(ctx.cwd, "package.json"))) command = "node --check src/index.ts 2>/dev/null || bun build ./src/index.ts --no-bundle --target=bun >/dev/null && echo syntax-ok";
    else command = "echo no-diagnostics-configured";
    const result = await runCommand({ command, cwd: ctx.cwd, timeoutMs, signal: ctx.signal });
    const combined = [result.stdout, result.stderr].filter(Boolean).join("\n").trimEnd();
    return { ok: result.exitCode === 0, output: clip(redactSecrets(`$ ${command}\n${combined || "(clean)"}${result.exitCode === 0 ? "" : `\n[exit ${result.exitCode}]`}`)) };
  },
};

const projectAnalysisTool: Tool = {
  name: "project_analysis", readOnly: true,
  definition: def("project_analysis", "Analyze the repository: languages, frameworks, package manager, scripts, entry/important files, git branch. Optionally rank files relevant to a query.", {
    query: { type: "string", description: "Optional task description for relevant-file ranking." },
  }),
  async execute(args, ctx) {
    const { analyzeProject, selectRelevantFiles, summarizeAnalysis } = await import("../context/engine.ts");
    const analysis = await analyzeProject(ctx.cwd);
    const relevant = typeof args.query === "string" && args.query.trim() ? await selectRelevantFiles(ctx.cwd, args.query, 12) : [];
    const extra = relevant.length ? `\nRelevant files:\n${relevant.map((r) => `- ${r.path} (${r.reasons.join("; ")})`).join("\n")}` : "";
    return { ok: true, output: clip(`${summarizeAnalysis(analysis, relevant)}\nSampled ${analysis.sampledFiles} files.${extra}`) };
  },
};

const useSkillTool: Tool = {
  name: "use_skill", readOnly: true,
  definition: def("use_skill", "Load a skill's full instructions (SKILL.md body) plus its reference/script inventory. Skills are instruction bundles; their scripts still need the bash tool + approval to run.", {
    name: { type: "string", description: "Skill name from the available-skills index." },
    reference: { type: "string", description: "Optional reference file name under the skill's references/ directory." },
  }, ["name"]),
  async execute(args, ctx) {
    const name = str(args, "name");
    const skills = ctx.skills ?? fallbackSkills;
    const skill = skills.find((s) => s.name === name);
    if (!skill) return { ok: false, output: `unknown skill "${name}". Available: ${skills.map((s) => s.name).join(", ") || "(none loaded)"}` };
    let out = `# Skill: ${skill.name}\n${skill.description ? `${skill.description}\n` : ""}${skill.body}`;
    if (skill.references.length) out += `\n\nReferences (load with use_skill {name, reference}): ${skill.references.join(", ")}`;
    if (skill.scripts.length) out += `\n\nScripts (run via bash with approval): ${skill.scripts.join(", ")}`;
    if (typeof args.reference === "string" && args.reference.trim()) {
      const { readSkillReference } = await import("../skills/skills.ts");
      const ref = await readSkillReference(skill as never, basename(args.reference));
      if (ref === undefined) return { ok: false, output: `reference not found or not allowed: ${args.reference}` };
      out += `\n\n--- reference: ${basename(args.reference)} ---\n${ref}`;
    }
    return { ok: true, output: clip(out) };
  },
};


const BUILTIN_TOOLS: Tool[] = [
  bashTool,
  readFileTool,
  writeFileTool,
  editFileTool,
  listFilesTool,
  globTool,
  grepTool,
  multiEditTool,
  webFetchTool,
  taskTool,
  deleteFileTool,
  createDirectoryTool,
  applyPatchTool,
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  gitBranchTool,
  gitCommitTool,
  runTestsTool,
  diagnosticsTool,
  projectAnalysisTool,
  useSkillTool,
];

const dynamicTools: Tool[] = [];

export function registerTool(tool: Tool): void {
  const idx = dynamicTools.findIndex((t) => t.name === tool.name);
  if (idx === -1) dynamicTools.push(tool);
  else dynamicTools[idx] = tool;
}

/** Remove dynamically registered tools by name (MCP/plugin lifecycle). */
export function unregisterTools(names: string[]): number {
  let removed = 0;
  for (let i = dynamicTools.length - 1; i >= 0; i--) {
    if (names.includes(dynamicTools[i]!.name)) { dynamicTools.splice(i, 1); removed++; }
  }
  return removed;
}

let fallbackSkills: NonNullable<ToolContext["skills"]> = [];

/** Skills used by use_skill when a caller (e.g. the TUI) does not pass ctx.skills. */
export function setFallbackSkills(skills: NonNullable<ToolContext["skills"]>): void {
  fallbackSkills = skills;
}

export function dynamicToolNames(): string[] {
  return dynamicTools.map((t) => t.name);
}

export function allTools(): Tool[] {
  return [...BUILTIN_TOOLS, ...dynamicTools];
}

export function toolDefinitions(
  mode: string = "build",
  enabled: Record<string, boolean> = {},
  subagents: string[] = [],
): ToolDefinition[] {
  return allTools()
    .filter(
      (tool) =>
        enabled[tool.name] !== false &&
        (mode !== "plan" || tool.readOnly || tool.name === "task"),
    )
    .map((tool) => (tool.name === "task" ? taskDefinition(subagents) : tool.definition));
}

function taskDefinition(subagents: string[]): ToolDefinition {
  const base = taskTool.definition;
  const parameters = structuredClone(base.function.parameters) as {
    properties: Record<string, unknown>;
  };
  parameters.properties.subagent_type = {
    type: "string",
    enum: subagents,
    description: "Which sub-agent handles it. Pick the one whose description fits the job.",
  };
  return { ...base, function: { ...base.function, parameters } };
}

export function permissionCategory(name: string): string {
  if (name === "bash" || name === "powershell" || name === "run_tests" || name === "diagnostics") return "bash";
  if (name === "write_file" || name === "edit_file" || name === "multiedit" || name === "apply_patch" || name === "create_directory") {
    return "edit";
  }
  if (name === "delete_file") return "delete";
  if (name === "git_commit" || name === "git_branch") return "git";
  if (name === "webfetch") return "webfetch";
  if (name === "task") return "task";
  if (name.includes("__")) return "mcp";
  return "read";
}

export function findTool(name: string): Tool | undefined {
  return allTools().find((tool) => tool.name === name);
}

export function isReadOnlyTool(name: string): boolean {
  return findTool(name)?.readOnly ?? false;
}

export async function executeTool(
  name: string,
  rawArgs: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  const tool = findTool(name);
  if (!tool) return { ok: false, output: `unknown tool: ${name}` };
  let args: Record<string, unknown>;
  try {
    const parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("arguments must be a JSON object");
    }
    args = parsed as Record<string, unknown>;
  } catch (error) {
    return { ok: false, output: `invalid arguments for ${name}: ${(error as Error).message}` };
  }
  try {
    return await tool.execute(args, ctx);
  } catch (error) {
    return { ok: false, output: `${name} failed: ${(error as Error).message}` };
  }
}

export function describeCall(name: string, rawArgs: string): string {
  try {
    const args = JSON.parse(rawArgs) as Record<string, unknown>;
    if (name === "bash" && typeof args.command === "string") return args.command;
    if (name === "task" && typeof args.description === "string") return `task: ${args.description}`;
    if (typeof args.path === "string") return `${name} ${args.path}`;
  } catch {
  }
  return name;
}
