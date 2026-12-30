// Context engine: lightweight repository understanding for the agent.
//
// Bounded, dependency-free analysis: language/framework detection from
// manifest files, package-manager + script discovery, important-file ranking,
// and keyword-based relevant-file selection so the agent does not need to read
// the whole tree for every instruction.

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";

export interface ProjectAnalysis {
  cwd: string;
  languages: Record<string, number>;
  frameworks: string[];
  packageManager?: string;
  scripts: Record<string, string>;
  manifests: string[];
  entryFiles: string[];
  importantFiles: string[];
  gitBranch?: string;
  sampledFiles: number;
}

const EXT_LANGUAGE: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".js": "JavaScript", ".jsx": "JavaScript",
  ".mjs": "JavaScript", ".cjs": "JavaScript", ".py": "Python", ".go": "Go",
  ".rs": "Rust", ".java": "Java", ".c": "C", ".h": "C", ".cpp": "C++", ".cc": "C++",
  ".cs": "C#", ".rb": "Ruby", ".php": "PHP", ".sh": "Shell", ".bash": "Shell",
  ".kt": "Kotlin", ".swift": "Swift", ".dart": "Dart", ".vue": "Vue", ".svelte": "Svelte",
  ".md": "Markdown", ".json": "JSON", ".toml": "TOML", ".yaml": "YAML", ".yml": "YAML",
  ".html": "HTML", ".css": "CSS", ".scss": "SCSS", ".sql": "SQL",
};

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", ".next", "vendor"]);

const IMPORTANT_BASENAMES = new Set([
  "README.md", "package.json", "tsconfig.json", "Cargo.toml", "go.mod", "pyproject.toml",
  "requirements.txt", "composer.json", "pubspec.yaml", "Dockerfile", "Makefile",
  "atlascode.json", ".env.example", "main.ts", "index.ts", "main.py", "main.go", "src.rs", "main.rs",
]);

const FRAMEWORK_HINTS: { dep: string; label: string }[] = [
  { dep: "next", label: "Next.js" },
  { dep: "react", label: "React" },
  { dep: "@angular/core", label: "Angular" },
  { dep: "vue", label: "Vue" },
  { dep: "svelte", label: "Svelte" },
  { dep: "express", label: "Express" },
  { dep: "fastify", label: "Fastify" },
  { dep: "hono", label: "Hono" },
  { dep: "@nestjs/core", label: "NestJS" },
  { dep: "astro", label: "Astro" },
  { dep: "nuxt", label: "Nuxt" },
  { dep: "bun", label: "Bun" },
  { dep: "@opentui/core", label: "OpenTUI" },
];

export async function walkFiles(cwd: string, maxFiles = 3000): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (out.length >= maxFiles) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".") && entry.isFile() && entry.name !== ".env.example") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(relative(cwd, full));
    }
  };
  await walk(cwd);
  return out;
}

async function readJsonSafe(path: string): Promise<Record<string, unknown> | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>; } catch { return undefined; }
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

export async function analyzeProject(cwd: string): Promise<ProjectAnalysis> {
  const files = await walkFiles(cwd);
  const languages: Record<string, number> = {};
  for (const file of files) {
    const lang = EXT_LANGUAGE[extname(file).toLowerCase()];
    if (lang) languages[lang] = (languages[lang] ?? 0) + 1;
  }
  const manifests = files.filter((f) => /(^|\/)(package\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements\.txt|composer\.json|pubspec\.yaml|Gemfile|pom\.xml|build\.gradle)$/.test(f));
  const frameworks: string[] = [];
  const scripts: Record<string, string> = {};
  const pkg = await readJsonSafe(join(cwd, "package.json"));
  if (pkg) {
    const deps = { ...((pkg.dependencies as object) ?? {}), ...((pkg.devDependencies as object) ?? {}) } as Record<string, unknown>;
    for (const hint of FRAMEWORK_HINTS) if (hint.dep in deps) frameworks.push(hint.label);
    if (pkg.scripts && typeof pkg.scripts === "object") {
      for (const [k, v] of Object.entries(pkg.scripts as Record<string, unknown>)) {
        if (typeof v === "string") scripts[k] = v;
      }
    }
  }
  if (manifests.some((m) => m.endsWith("Cargo.toml"))) frameworks.push("Rust");
  if (manifests.some((m) => m.endsWith("go.mod"))) frameworks.push("Go");
  if (manifests.some((m) => m.endsWith("pyproject.toml") || m.endsWith("requirements.txt"))) frameworks.push("Python");

  let packageManager: string | undefined;
  if (await exists(join(cwd, "bun.lock")) || await exists(join(cwd, "bun.lockb"))) packageManager = "bun";
  else if (await exists(join(cwd, "pnpm-lock.yaml"))) packageManager = "pnpm";
  else if (await exists(join(cwd, "yarn.lock"))) packageManager = "yarn";
  else if (await exists(join(cwd, "package-lock.json"))) packageManager = "npm";

  const entryFiles = files.filter((f) => /(^|\/)(main|index|app|server)\.(ts|tsx|js|jsx|py|go|rs)$/.test(f)).slice(0, 20);
  const importantFiles = files.filter((f) => IMPORTANT_BASENAMES.has(basename(f))).slice(0, 30);

  let gitBranch: string | undefined;
  try {
    const proc = Bun.spawn(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, stdout: "pipe", stderr: "ignore" });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    gitBranch = text.trim() || undefined;
  } catch { /* not a git repo */ }

  return { cwd, languages, frameworks: [...new Set(frameworks)], packageManager, scripts, manifests, entryFiles, importantFiles, gitBranch, sampledFiles: files.length };
}

export interface RelevantFile {
  path: string;
  score: number;
  reasons: string[];
}

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9_./-]+/).filter((t) => t.length >= 3);
}

/**
 * Rank files for a user instruction by keyword overlap with path/name, plus
 * boosts for entry/manifest/important files. Pure path heuristics (no content
 * reads), so it is cheap enough to run on every turn.
 */
export async function selectRelevantFiles(cwd: string, query: string, limit = 12): Promise<RelevantFile[]> {
  const files = await walkFiles(cwd);
  const tokens = tokenize(query);
  const scored: RelevantFile[] = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const base = basename(lower);
    let score = 0;
    const reasons: string[] = [];
    for (const token of tokens) {
      if (base.includes(token)) { score += 3; reasons.push(`name matches "${token}"`); }
      else if (lower.includes(token)) { score += 1; reasons.push(`path mentions "${token}"`); }
    }
    if (IMPORTANT_BASENAMES.has(basename(file))) { score += 2; reasons.push("project-important file"); }
    if (/(^|\/)(main|index|app|server)\./.test(lower)) { score += 1; reasons.push("entry point"); }
    if (score > 0) scored.push({ path: file, score, reasons: [...new Set(reasons)].slice(0, 3) });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit);
}

/** Compact, bounded summary injected into the system prompt. */
export function summarizeAnalysis(analysis: ProjectAnalysis, relevant: RelevantFile[] = []): string {
  const lines: string[] = [];
  const langs = Object.entries(analysis.languages).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([l, n]) => `${l} (${n})`);
  if (langs.length) lines.push(`Languages: ${langs.join(", ")}`);
  if (analysis.frameworks.length) lines.push(`Frameworks/runtimes: ${analysis.frameworks.join(", ")}`);
  if (analysis.packageManager) lines.push(`Package manager: ${analysis.packageManager}`);
  const scriptNames = Object.keys(analysis.scripts).slice(0, 12);
  if (scriptNames.length) lines.push(`Scripts: ${scriptNames.join(", ")}`);
  if (analysis.gitBranch) lines.push(`Git branch: ${analysis.gitBranch}`);
  if (analysis.manifests.length) lines.push(`Manifests: ${analysis.manifests.join(", ")}`);
  if (relevant.length) lines.push(`Likely relevant files for this task: ${relevant.map((r) => r.path).join(", ")}`);
  return lines.join("\n");
}

export async function buildContextSummary(cwd: string, query = ""): Promise<string> {
  const analysis = await analyzeProject(cwd);
  const relevant = query ? await selectRelevantFiles(cwd, query, 10) : [];
  return summarizeAnalysis(analysis, relevant);
}
