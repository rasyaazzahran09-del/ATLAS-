// Shared security helpers: secret masking/redaction and sensitive-path rules.
// Used by providers, tools, servers, and audit logging. Never logs full keys.

export function maskKey(key: string | undefined | null): string {
  if (!key) return "(none)";
  const k = key.trim();
  if (k.length <= 4) return "••••";
  return `••••${k.slice(-4)}`;
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /AIza[A-Za-z0-9_-]{10,}/g,
  /(Bearer\s+)[A-Za-z0-9._-]{8,}/gi,
  /((?:api[_-]?key|authorization|password|secret|token)\s*[:=]\s*)\S+/gi,
];

/** Redact likely secrets from arbitrary text before it reaches logs/UI. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_m, prefix: string) =>
      prefix ? `${prefix}••••` : "••••",
    );
  }
  return out;
}

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".npmrc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "auth.json",
  "credentials.json",
  ".credentials",
]);

const SENSITIVE_SEGMENTS = [".ssh", ".gnupg", ".aws", ".kube", ".docker"];

/**
 * A path is "sensitive" when it names a credential/secret file or lives under
 * a credential directory. The permission engine denies these by default.
 */
export function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  const base = parts.at(-1) ?? "";
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.") && ![".env.example", ".env.sample", ".env.template"].includes(base)) return true;
  if (base.endsWith(".pem") || base.endsWith(".key") || base === "authorized_keys") return true;
  return parts.some((part) => SENSITIVE_SEGMENTS.includes(part));
}

export function isPathInside(root: string, target: string): boolean {
  const strip = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = strip(root);
  const t = strip(target);
  return t === r || t.startsWith(`${r}/`);
}
