const WINDOWS_FORBIDDEN_RE = /[<>:"\\|?*\x00-\x1f]/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const FORBIDDEN_SEGMENTS = new Set([
  ".git",
  ".obsidian",
  ".obsidian-mobile",
  ".trash",
  "node_modules",
]);
const SSH_KEY_UNSAFE_RE = /[\x00-\x1f\x7f"'`$;|&<>()\r\n]/;

/**
 * Canonical cross-OS Vault relative path normalizer (macOS NFD -> NFC, POSIX '/').
 * Returns null if path is unsafe (traversal, absolute, reserved, or forbidden dir segments).
 */
export function normalizeVaultPath(raw) {
  if (typeof raw !== "string") return null;
  const nfc = raw.normalize("NFC").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!nfc) return null;
  const parts = nfc.split("/");
  const clean = [];
  for (const seg of parts) {
    if (!seg || seg === "." || seg === "..") return null;
    if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) return null;
    if (WINDOWS_FORBIDDEN_RE.test(seg)) return null;
    if (seg.endsWith(" ") || seg.endsWith(".")) return null;
    if (WINDOWS_RESERVED_RE.test(seg)) return null;
    clean.push(seg);
  }
  return clean.join("/");
}

/**
 * Case-folding key for detecting cross-OS (macOS/Windows) case-only collisions.
 */
export function caseFoldPath(normalizedPath) {
  return normalizedPath.normalize("NFC").toLowerCase();
}

/**
 * Validates that a document name adheres to our protocol namespace:
 * - "__vault_tree__" (single vault tree metadata CRDT)
 * - "note:<uuid-or-id>" (per-note Y.Text CRDT)
 */
export function isValidDocName(name) {
  if (name === "__vault_tree__") return true;
  return /^note:[A-Za-z0-9_-]{6,64}$/.test(name);
}

/**
 * Validates an SSH private key path before interpolation into GIT_SSH_COMMAND.
 * Returns normalized string or "" if empty; throws 400 error if unsafe characters exist.
 */
export function validateSshKeyPath(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (SSH_KEY_UNSAFE_RE.test(trimmed)) {
    throw Object.assign(new Error("SSH key path contains unsafe characters"), { status: 400 });
  }
  return trimmed;
}

/**
 * POSIX single-quote wrapper for safe shell argument passing.
 */
export function shellSingleQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}
