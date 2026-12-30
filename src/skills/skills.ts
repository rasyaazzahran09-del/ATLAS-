// Skills system: SKILL.md bundles discovered from project and global dirs.
//
// A skill is a directory containing SKILL.md (front-matter: name, description)
// plus optional reference files and scripts. Atlascode loads metadata + body for
// matching skills, indexes them into the system prompt, and exposes a
// `use_skill` tool that returns the full body on demand. Skill scripts are
// never executed automatically — running them goes through the normal bash
// tool + approval gateway.

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { atlascodeHome } from "../settings.ts";

export interface Skill {
  name: string;
  description: string;
  /** Absolute path of the skill directory. */
  dir: string;
  skillFile: string;
  scope: "project" | "global";
  body: string;
  references: string[];
  scripts: string[];
  enabled: boolean;
}

export interface SkillLoadOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  /** Names to disable (from atlascode.json `skills.disabled`). */
  disabled?: string[];
}

export function skillSearchDirs(cwd: string, env: Record<string, string | undefined> = process.env): { dir: string; scope: "project" | "global" }[] {
  return [
    { dir: join(cwd, ".atlascode", "skills"), scope: "project" },
    { dir: join(cwd, "skills"), scope: "project" },
    { dir: join(atlascodeHome(env), "skills"), scope: "global" },
  ];
}

function parseFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  if (!text.startsWith("---")) return { meta: {}, body: text.trim() };
  const end = text.indexOf("\n---", 3);
  if (end === -1) return { meta: {}, body: text.trim() };
  const block = text.slice(3, end);
  const body = text.slice(end + 4).trim();
  const meta: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (m) meta[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body };
}

async function listSubdir(dir: string, sub: string): Promise<string[]> {
  try {
    const entries = await readdir(join(dir, sub), { withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => e.name).sort();
  } catch { return []; }
}

async function loadSkillDir(dir: string, scope: "project" | "global", disabled: Set<string>): Promise<Skill | undefined> {
  const skillFile = join(dir, "SKILL.md");
  let text: string;
  try { text = await readFile(skillFile, "utf8"); } catch { return undefined; }
  const { meta, body } = parseFrontMatter(text);
  const name = meta.name || basename(dir);
  return {
    name,
    description: meta.description ?? "",
    dir,
    skillFile,
    scope,
    body,
    references: await listSubdir(dir, "references"),
    scripts: await listSubdir(dir, "scripts"),
    enabled: !disabled.has(name),
  };
}

export async function loadSkills(options: SkillLoadOptions): Promise<Skill[]> {
  const disabled = new Set(options.disabled ?? []);
  const skills: Skill[] = [];
  const seen = new Set<string>();
  for (const { dir, scope } of skillSearchDirs(options.cwd, options.env ?? process.env)) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        const skill = await loadSkillDir(join(dir, entry.name), scope, disabled);
        if (skill && !seen.has(skill.name)) { seen.add(skill.name); skills.push(skill); }
      } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
        // Loose single-file skill: <name>.md acts as its own SKILL.md.
        const file = join(dir, entry.name);
        try {
          const text = await readFile(file, "utf8");
          const { meta, body } = parseFrontMatter(text);
          const name = meta.name || entry.name.slice(0, -3);
          if (!seen.has(name)) {
            seen.add(name);
            skills.push({ name, description: meta.description ?? "", dir, skillFile: file, scope, body, references: [], scripts: [], enabled: !disabled.has(name) });
          }
        } catch { continue; }
      }
    }
  }
  return skills;
}

/** Keyword overlap between the user prompt and skill name/description/body head. */
export function matchSkills(skills: Skill[], prompt: string, limit = 3): Skill[] {
  const tokens = new Set(prompt.toLowerCase().split(/[^a-z0-9_-]+/).filter((t) => t.length >= 3));
  if (tokens.size === 0) return [];
  const scored = skills.filter((s) => s.enabled).map((skill) => {
    const haystack = `${skill.name} ${skill.description} ${skill.body.slice(0, 2000)}`.toLowerCase();
    let score = 0;
    for (const token of tokens) if (haystack.includes(token)) score++;
    if (skill.name.toLowerCase().split(/[^a-z0-9]+/).some((part) => tokens.has(part))) score += 2;
    return { skill, score };
  }).filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.skill);
}

export function skillIndexPrompt(skills: Skill[]): string {
  const enabled = skills.filter((s) => s.enabled);
  if (enabled.length === 0) return "";
  const lines = enabled.map((s) => `- ${s.name}: ${s.description || "(no description)"}`);
  return `\n\nAvailable skills (call use_skill with the name to load full instructions):\n${lines.join("\n")}`;
}

/** Render matched skills fully into the system prompt (bounded). */
export function matchedSkillsPrompt(skills: Skill[], maxChars = 12_000): string {
  if (skills.length === 0) return skillIndexPrompt([]);
  const parts: string[] = [];
  let used = 0;
  for (const skill of skills) {
    const block = `\n\n--- SKILL: ${skill.name} ---\n${skill.body}`;
    if (used + block.length > maxChars) {
      parts.push(block.slice(0, Math.max(0, maxChars - used)));
      break;
    }
    parts.push(block);
    used += block.length;
  }
  return parts.join("");
}

export async function readSkillReference(skill: Skill, refName: string): Promise<string | undefined> {
  // References stay inside the skill directory; scripts are listed, not read/executed here.
  const target = resolve(skill.dir, "references", basename(refName));
  if (!target.startsWith(resolve(skill.dir))) return undefined;
  try {
    const info = await stat(target);
    if (!info.isFile() || info.size > 100_000) return undefined;
    return await readFile(target, "utf8");
  } catch { return undefined; }
}

export function skillDirOf(skillFile: string): string {
  return dirname(skillFile);
}
