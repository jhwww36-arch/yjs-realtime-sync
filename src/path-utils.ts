const WINDOWS_FORBIDDEN_RE = /[<>:"\\|?*]/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const ALWAYS_IGNORED_PREFIXES = [".git/", ".trash/", "node_modules/"];
const ALWAYS_IGNORED_EXACT = new Set([".DS_Store", "Thumbs.db", "_sync_attachments_manifest.json"]);

function hasControlChars(seg: string): boolean {
  for (let i = 0; i < seg.length; i++) {
    if (seg.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

/**
 * Canonical NFC + POSIX '/' vault path normalizer (macOS NFD == Windows NFC).
 */
export function normalizeVaultPath(raw: string): string | null {
  if (!raw || typeof raw !== "string") return null;
  const nfc = raw.normalize("NFC").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!nfc) return null;
  const parts = nfc.split("/");
  const clean: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === "." || seg === "..") return null;
    if (WINDOWS_FORBIDDEN_RE.test(seg) || hasControlChars(seg)) return null;
    if (seg.endsWith(" ") || seg.endsWith(".")) return null;
    if (WINDOWS_RESERVED_RE.test(seg)) return null;
    clean.push(seg);
  }
  return clean.join("/");
}

export function caseFoldPath(normalized: string): string {
  return normalized.normalize("NFC").toLowerCase();
}

export function isMarkdownPath(normalized: string): boolean {
  return normalized.toLowerCase().endsWith(".md");
}

export function compileIgnoreMatchers(rawPatterns: string): RegExp[] {
  const regexes: RegExp[] = [];
  for (const line of String(rawPatterns || "").split(/[\r\n,]+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      regexes.push(new RegExp(trimmed, "i"));
    } catch {
      // Ignore malformed user regex gracefully
    }
  }
  return regexes;
}

export function shouldIgnorePath(
  rawPath: string,
  extraRegexes: RegExp[] = [],
  configDir?: string
): boolean {
  const normalized = rawPath.normalize("NFC").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return true;
  const baseName = normalized.split("/").pop() || "";
  if (ALWAYS_IGNORED_EXACT.has(baseName)) return true;

  if (configDir) {
    const cleanConfig = configDir.normalize("NFC").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (cleanConfig && (normalized === cleanConfig || normalized.startsWith(`${cleanConfig}/`))) {
      return true;
    }
  }

  for (const prefix of ALWAYS_IGNORED_PREFIXES) {
    if (normalized === prefix.slice(0, -1) || normalized.startsWith(prefix)) {
      return true;
    }
  }
  for (const re of extraRegexes) {
    if (re.test(normalized)) return true;
  }
  return false;
}

const TRAILING_CONFLICT_RE = /(\s*\(conflict-[^)]+\))+$/i;

/**
 * Deterministic cross-OS conflict rename when two offline devices create distinct files
 * colliding on the same case-folded path.
 * Never nests `(conflict-...)` suffixes and caps stem length to prevent Windows MAX_PATH errors.
 */
export function buildConflictPath(
  normalizedPath: string,
  deviceName: string,
  existingFoldedPaths?: ReadonlyMap<string, unknown> | ReadonlySet<string>
): string {
  const safeDevice =
    (deviceName || "device").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "device";
  const lastSlash = normalizedPath.lastIndexOf("/");
  const dir = lastSlash >= 0 ? normalizedPath.slice(0, lastSlash + 1) : "";
  const file = lastSlash >= 0 ? normalizedPath.slice(lastSlash + 1) : normalizedPath;
  const dot = file.lastIndexOf(".");
  const rawStem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  const cleanStem = (rawStem.replace(TRAILING_CONFLICT_RE, "").trim() || rawStem).slice(0, 100);

  const hasCollision = (candidate: string): boolean => {
    if (!existingFoldedPaths) return false;
    return existingFoldedPaths.has(caseFoldPath(candidate));
  };

  const first = `${dir}${cleanStem} (conflict-${safeDevice})${ext}`;
  if (!hasCollision(first)) return first;

  for (let i = 2; i <= 999; i++) {
    const candidate = `${dir}${cleanStem} (conflict-${safeDevice}-${i})${ext}`;
    if (!hasCollision(candidate)) return candidate;
  }
  return `${dir}${cleanStem} (conflict-${safeDevice}-${Date.now().toString(36)})${ext}`;
}

export function randomId(bytes = 10): string {
  const arr = new Uint8Array(bytes);
  window.crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  const bytes =
    typeof data === "string"
      ? new TextEncoder().encode(data)
      : data instanceof Uint8Array
        ? new Uint8Array(data)
        : new Uint8Array(data);
  const digest = await window.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
