import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Y from "yjs";
import WebSocket from "ws";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import diff from "fast-diff";
import { createSyncServer } from "../src/index.mjs";

function applyMinimalDiff(ytext, nextText) {
  const cur = ytext.toString();
  if (cur === nextText) return;
  const diffs = diff(cur, nextText);
  ytext.doc.transact(() => {
    let cursor = 0;
    for (const [op, txt] of diffs) {
      if (op === diff.EQUAL) cursor += txt.length;
      else if (op === diff.DELETE) ytext.delete(cursor, txt.length);
      else if (op === diff.INSERT) {
        ytext.insert(cursor, txt);
        cursor += txt.length;
      }
    }
  }, "disk-diff");
}

test("live WS torture: first-frame auth, concurrent Frontmatter+body CRDT merge, idle RAM eviction", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yjs-ws-torture-"));
  const dataDir = path.join(tmpRoot, "data");
  const token = "torture-test-token-0123456789abcdef";

  const app = createSyncServer({
    dataDir,
    tokens: token,
    debounceMs: 100,
    maxDebounceMs: 300,
    quiet: true,
  });

  await new Promise((resolve) => app.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = app.httpServer.address();
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  let wsA, wsB, provA, provB, badWs, badProv;
  try {
    // 1. Bad token must be rejected via first-frame auth
    let authFailed = false;
    badWs = new HocuspocusProviderWebsocket({ url: wsUrl, WebSocketPolyfill: WebSocket, connect: true, maxAttempts: 1 });
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      badProv = new HocuspocusProvider({
        websocketProvider: badWs,
        name: "note:authcheck1",
        document: new Y.Doc(),
        token: "wrong-token-1234567890",
        onAuthenticationFailed: () => {
          authFailed = true;
          clearTimeout(t);
          resolve();
        },
      });
    });
    assert.equal(authFailed, true, "Invalid token should trigger onAuthenticationFailed");
    badProv.destroy();
    badWs.destroy();

    // 2. Two real concurrent WS clients editing the same note simultaneously
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    wsA = new HocuspocusProviderWebsocket({ url: wsUrl, WebSocketPolyfill: WebSocket, connect: true });
    wsB = new HocuspocusProviderWebsocket({ url: wsUrl, WebSocketPolyfill: WebSocket, connect: true });

    const syncedA = new Promise((r) => {
      provA = new HocuspocusProvider({
        websocketProvider: wsA,
        name: "note:concurrent01",
        document: docA,
        token,
        onSynced: r,
      });
    });
    const syncedB = new Promise((r) => {
      provB = new HocuspocusProvider({
        websocketProvider: wsB,
        name: "note:concurrent01",
        document: docB,
        token,
        onSynced: r,
      });
    });
    await Promise.all([syncedA, syncedB]);

    // Initial note text
    const initial = "---\ntags: MOCs\n---\n# Weekly Post\nDraft paragraph.";
    applyMinimalDiff(docA.getText("content"), initial);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(docB.getText("content").toString(), initial);

    // Concurrent edits: Device A updates frontmatter properties while Device B appends to body
    const afterFrontmatter = "---\ntags: MOCs\nplatforms:\n  - Web\n  - Mobile\ncompleted: true\n---\n# Weekly Post\nDraft paragraph.";
    applyMinimalDiff(docA.getText("content"), afterFrontmatter);
    docB.getText("content").insert(docB.getText("content").length, "\nAdded on second device simultaneously!");

    await new Promise((r) => setTimeout(r, 350));
    const textA = docA.getText("content").toString();
    const textB = docB.getText("content").toString();

    assert.equal(textA, textB, "Both devices must converge identically");
    assert.match(textA, /platforms:/, "Frontmatter edit preserved");
    assert.match(textA, /completed: true/, "Completed flag preserved");
    assert.match(textA, /Added on second device simultaneously!/, "Concurrent body edit preserved");
    assert.equal((textA.match(/# Weekly Post/g) || []).length, 1, "No text duplication");

    // 3. Disconnect both clients -> verify server flushes to SQLite AND evicts doc from RAM
    provA.destroy();
    provB.destroy();
    wsA.destroy();
    wsB.destroy();
    docA.destroy();
    docB.destroy();

    await new Promise((r) => setTimeout(r, 500));
    assert.equal(app.hocuspocus.documents.size, 0, "Idle Y.Doc must be evicted from server RAM");

    const stored = app.store.fetch("note:concurrent01");
    assert.ok(stored && stored.byteLength > 0, "Compacted state persisted in SQLite");
    const verifyDoc = new Y.Doc();
    Y.applyUpdate(verifyDoc, stored);
    assert.equal(verifyDoc.getText("content").toString(), textA, "Persisted SQLite state matches converged text");
    verifyDoc.destroy();
  } finally {
    try { provA?.destroy(); } catch {}
    try { provB?.destroy(); } catch {}
    try { wsA?.destroy(); } catch {}
    try { wsB?.destroy(); } catch {}
    await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
