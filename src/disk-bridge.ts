import * as Y from "yjs";
import diff from "fast-diff";
import { sha256Hex } from "./path-utils";

export const ORIGIN_DISK_SYNC = "yjs-sync-disk";
export const ORIGIN_CM6_LOCAL = "yjs-sync-cm6";

const MAX_SLOTS_PER_PATH = 16;

interface EchoSlot {
  hash: string;
  expiresAt: number;
}

/**
 * Applies a minimal character-level diff from `nextText` into `ytext` inside a single
 * Yjs transaction. Never wipes and re-inserts the whole file, so Properties UI /
 * `processFrontMatter` / external script edits merge cleanly with concurrent edits.
 */
export function applyMinimalDiffToYText(
  ytext: Y.Text,
  nextText: string,
  origin: string = ORIGIN_DISK_SYNC
): boolean {
  const current = ytext.toString();
  if (current === nextText) return false;

  const diffs = diff(current, nextText);
  const doc = ytext.doc;
  const apply = () => {
    let cursor = 0;
    for (const [op, text] of diffs) {
      if (op === diff.EQUAL) {
        cursor += text.length;
      } else if (op === diff.DELETE) {
        ytext.delete(cursor, text.length);
      } else if (op === diff.INSERT) {
        ytext.insert(cursor, text);
        cursor += text.length;
      }
    }
  };

  if (doc) {
    doc.transact(apply, origin);
  } else {
    apply();
  }
  return true;
}

/**
 * Multi-slot echo-suppression cache: prevents remote Yjs writes, deletes, and renames
 * from re-triggering Obsidian's `vault.on(...)` handlers, while tolerating rapid typing
 * and delayed autosave callbacks without losing earlier hashes.
 */
export class EchoSuppressor {
  private entries = new Map<string, EchoSlot[]>();
  private renames = new Map<string, number>();

  private addSlot(normalizedPath: string, hash: string, ttlMs: number): void {
    const now = Date.now();
    const list = (this.entries.get(normalizedPath) || []).filter((s) => s.expiresAt > now);
    list.push({ hash, expiresAt: now + ttlMs });
    if (list.length > MAX_SLOTS_PER_PATH) {
      list.splice(0, list.length - MAX_SLOTS_PER_PATH);
    }
    this.entries.set(normalizedPath, list);
  }

  private hasSlot(normalizedPath: string, hash: string): boolean {
    const list = this.entries.get(normalizedPath);
    if (!list || list.length === 0) return false;
    const now = Date.now();
    const alive = list.filter((s) => s.expiresAt > now);
    if (alive.length === 0) {
      this.entries.delete(normalizedPath);
      return false;
    }
    if (alive.length !== list.length) {
      this.entries.set(normalizedPath, alive);
    }
    return alive.some((s) => s.hash === hash);
  }

  async markTextWrite(normalizedPath: string, text: string, ttlMs = 10_000): Promise<void> {
    const hash = await sha256Hex(text);
    this.addSlot(normalizedPath, hash, ttlMs);
  }

  markBinaryHash(normalizedPath: string, hash: string, ttlMs = 10_000): void {
    this.addSlot(normalizedPath, hash, ttlMs);
  }

  markDelete(normalizedPath: string, ttlMs = 6000): void {
    this.addSlot(normalizedPath, "__DELETED__", ttlMs);
  }

  markRename(oldPath: string, newPath: string, ttlMs = 6000): void {
    this.renames.set(`${oldPath}\u0000${newPath}`, Date.now() + ttlMs);
  }

  async isSuppressedText(normalizedPath: string, text: string): Promise<boolean> {
    if (!this.entries.has(normalizedPath)) return false;
    const hash = await sha256Hex(text);
    return this.hasSlot(normalizedPath, hash);
  }

  isSuppressedHash(normalizedPath: string, hash: string): boolean {
    return this.hasSlot(normalizedPath, hash);
  }

  isSuppressedDelete(normalizedPath: string): boolean {
    return this.hasSlot(normalizedPath, "__DELETED__");
  }

  isSuppressedRename(oldPath: string, newPath: string): boolean {
    const key = `${oldPath}\u0000${newPath}`;
    const exp = this.renames.get(key);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.renames.delete(key);
      return false;
    }
    this.renames.delete(key);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.renames.clear();
  }
}
