import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Y from "yjs";
import { createSyncServer } from "../src/index.mjs";
import { normalizeVaultPath, caseFoldPath, validateSshKeyPath, shellSingleQuote } from "../src/path-utils.mjs";
import { rebuildFromMarkdown } from "../scripts/rebuild-from-markdown.mjs";

test("path-utils: cross-OS NFC normalization, traversal, .git & SSH key validation", () => {
  // macOS NFD vs Windows NFC normalize identically
  const nfd = "Work/caf\u0065\u0301/测试.md";
  const nfc = "Work/caf\u00e9/测试.md";
  assert.equal(normalizeVaultPath(nfd), normalizeVaultPath(nfc));
  assert.equal(caseFoldPath(normalizeVaultPath("Work/Note.md")), caseFoldPath(normalizeVaultPath("work/note.md")));

  // Traversal, forbidden dirs (.git/.obsidian), Windows illegal chars, reserved names rejected
  assert.equal(normalizeVaultPath("../secret.md"), null);
  assert.equal(normalizeVaultPath(".git/config"), null);
  assert.equal(normalizeVaultPath("sub/.GIT/hooks/pre-commit"), null);
  assert.equal(normalizeVaultPath(".obsidian/workspace.json"), null);
  assert.equal(normalizeVaultPath("a/b:c.md"), null);
  assert.equal(normalizeVaultPath("a/CON.md"), null);
  assert.equal(normalizeVaultPath("a/trailing."), null);

  // SSH key validation & POSIX quoting
  assert.equal(validateSshKeyPath("/app/keys/deploy_key"), "/app/keys/deploy_key");
  assert.throws(() => validateSshKeyPath("/app/keys/k; rm -rf /"));
  assert.equal(shellSingleQuote("/app/keys/my key"), "'/app/keys/my key'");
});

test("first-run Admin Registration & Login: password auth is separate from Sync Token, cookie unlocks config & token viewing", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yjs-setup-test-"));
  const dataDir = path.join(tmpRoot, "data");

  const app = createSyncServer({
    dataDir,
    tokens: "",
    quiet: true,
  });

  await new Promise((resolve) => app.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = app.httpServer.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Web Console HTML & bootstrap public; sync & admin APIs fail closed (401)
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Obsidian Yjs Sync/);

    const boot1 = await fetch(`${base}/admin/api/bootstrap`).then((r) => r.json());
    assert.equal(boot1.configured, false);
    assert.equal(boot1.hasAdminAccount, false);

    assert.equal((await fetch(`${base}/status`)).status, 401);
    assert.equal((await fetch(`${base}/admin/api/config`)).status, 401);

    // 2. Wrong setup code rejected
    const badReg = await fetch(`${base}/admin/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setupCode: "WRONG-CODE", password: "Password123!" }),
    });
    assert.equal(badReg.status, 401);

    // 3. Valid registration sets admin password (no username required) + auto-generates 64-char Sync Token
    const regRes = await fetch(`${base}/admin/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        setupCode: app.settings.setupCode,
        password: "MyAdminPassword123!",
        publicUrl: "https://sync.example.com",
      }),
    });
    assert.equal(regRes.status, 201);
    const setCookie = regRes.headers.get("set-cookie") || "";
    assert.match(setCookie, /yjs_admin_session=/);
    const regData = await regRes.json();
    assert.ok(regData.token.length >= 64, "Auto-generated Sync Token must be >= 64 chars");
    assert.equal(regData.config.publicUrl, "https://sync.example.com");

    // Registration permanently locked once admin password exists
    const retryReg = await fetch(`${base}/admin/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setupCode: "anything", password: "Password123!" }),
    });
    assert.equal(retryReg.status, 403);

    // 4. Sync Token CANNOT access /admin/api/config (strict separation from admin password!)
    const tokOnAdmin = await fetch(`${base}/admin/api/config`, {
      headers: { Authorization: `Bearer ${regData.token}` },
    });
    assert.equal(tokOnAdmin.status, 401);

    // 5. Password-only login returns session cookie -> can read full Sync Tokens
    const badLogin = await fetch(`${base}/admin/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "WrongPassword!" }),
    });
    assert.equal(badLogin.status, 401);

    const loginRes = await fetch(`${base}/admin/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "MyAdminPassword123!" }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    const adminHeaders = { Cookie: cookieHeader, "Content-Type": "application/json" };

    const cfg = await fetch(`${base}/admin/api/config`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(cfg.config.tokens[0].value, regData.token, "Admin console can retrieve full Sync Token on new devices");

    // Domain validation check rejects invalid hostnames cleanly
    const badDom = await fetch(`${base}/admin/api/domain/check`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ domain: "not a domain!!" }),
    });
    assert.equal(badDom.status, 400);

    // Hot-reload server settings via Admin Console
    const upd = await fetch(`${base}/admin/api/config`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ maxBlobMb: 25, exportIncludeBlobs: true }),
    });
    assert.equal(upd.status, 200);
    assert.equal(app.blobs.maxFileBytes, 25 * 1024 * 1024);
    assert.equal(app.exporter.includeBlobs, true);

    // Token rotation via Admin Console
    assert.equal((await fetch(`${base}/admin/api/tokens/0`, { method: "DELETE", headers: adminHeaders })).status, 400);
    const addRes = await fetch(`${base}/admin/api/tokens`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(addRes.status, 201);
    const delFirst = await fetch(`${base}/admin/api/tokens/0`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert.equal(delFirst.status, 200);

    // Password change invalidates old session cookie
    const chPass = await fetch(`${base}/admin/api/password`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({
        currentPassword: "MyAdminPassword123!",
        newPassword: "NewAdminPassword456!",
      }),
    });
    assert.equal(chPass.status, 200);
    assert.equal((await fetch(`${base}/admin/api/config`, { headers: adminHeaders })).status, 401);
  } finally {
    await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("server end-to-end: auth, blobs SHA-256 dedup, chunk quota/cap, one-way export & manifest binary recovery", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yjs-sync-test-"));
  const dataDir = path.join(tmpRoot, "data");
  const exportDir = path.join(tmpRoot, "mirror");
  const token = "super-secret-sync-token-0123456789abcdef";

  const app = createSyncServer({
    dataDir,
    exportDir,
    tokens: token,
    maxBlobBytes: 1024 * 1024,
    quiet: true,
  });

  await new Promise((resolve) => app.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = app.httpServer.address();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${token}` };

  try {
    // 1. Health open, /status requires auth
    const h = await fetch(`${base}/health`);
    assert.equal(h.status, 200);
    const unauth = await fetch(`${base}/status`);
    assert.equal(unauth.status, 401);

    // 2. Content-addressed blob upload, hash verification, deduplication, download
    const payload = Buffer.from("fake-png-binary-content-12345");
    const hash = crypto.createHash("sha256").update(payload).digest("hex");

    const badPut = await fetch(`${base}/blobs/${"a".repeat(64)}`, {
      method: "PUT",
      headers: authHeaders,
      body: payload,
    });
    assert.equal(badPut.status, 400);

    const put1 = await fetch(`${base}/blobs/${hash}`, {
      method: "PUT",
      headers: authHeaders,
      body: payload,
    });
    assert.equal(put1.status, 201);
    const p1Json = await put1.json();
    assert.equal(p1Json.deduplicated, false);

    const put2 = await fetch(`${base}/blobs/${hash}`, {
      method: "PUT",
      headers: authHeaders,
      body: payload,
    });
    assert.equal(put2.status, 200);
    const p2Json = await put2.json();
    assert.equal(p2Json.deduplicated, true);

    const got = Buffer.from(await (await fetch(`${base}/blobs/${hash}`, { headers: authHeaders })).arrayBuffer());
    assert.deepEqual(got, payload);

    // 2b. Chunked blob upload + malformed JSON 400 + oversized commit body 413 + async streaming commit
    const bigPayload = Buffer.concat([Buffer.from("chunk-zero-data-"), Buffer.from("chunk-one-data-987654321")]);
    const bigHash = crypto.createHash("sha256").update(bigPayload).digest("hex");
    const c0 = await fetch(`${base}/blobs/${bigHash}/chunk/0`, { method: "PUT", headers: authHeaders, body: bigPayload.subarray(0, 16) });
    assert.equal(c0.status, 200);
    const c1 = await fetch(`${base}/blobs/${bigHash}/chunk/1`, { method: "PUT", headers: authHeaders, body: bigPayload.subarray(16) });
    assert.equal(c1.status, 200);

    // Pending chunk bytes must be counted in stats
    assert.ok(app.blobs.getStats().pendingChunkBytes >= bigPayload.byteLength);

    const badJson = await fetch(`${base}/blobs/${bigHash}/commit`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);

    const hugeCommit = await fetch(`${base}/blobs/${bigHash}/commit`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(70 * 1024) }),
    });
    assert.equal(hugeCommit.status, 413);

    const committed = await fetch(`${base}/blobs/${bigHash}/commit`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ totalChunks: 2 }),
    });
    assert.equal(committed.status, 201);
    const gotBig = Buffer.from(await (await fetch(`${base}/blobs/${bigHash}`, { headers: authHeaders })).arrayBuffer());
    assert.deepEqual(gotBig, bigPayload);
    assert.equal(app.blobs.getStats().pendingChunkBytes, 0);

    // 3. Seed Yjs docs (simulating concurrent CRDT merge of frontmatter + body)
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    docA.getText("content").insert(0, "---\ntags: MOCs\n---\nHello world");
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

    docA.getText("content").insert(15, "platforms:\n  - Web\n");
    docB.getText("content").insert(docB.getText("content").length, "\nLine from Device B");

    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB));
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    assert.equal(docA.getText("content").toString(), docB.getText("content").toString());

    // Persist note + vault tree to SQLite
    app.store.store("note:noteid001", Y.encodeStateAsUpdate(docA));
    const treeDoc = new Y.Doc();
    treeDoc.getMap("files").set("noteid001", {
      id: "noteid001",
      path: "Work/Demo/Hello.md",
      kind: "markdown",
      deleted: false,
      updatedAt: Date.now(),
    });
    treeDoc.getMap("files").set("binid001", {
      id: "binid001",
      path: "Work/Demo/pic.png",
      kind: "binary",
      hash,
      size: payload.byteLength,
      deleted: false,
      updatedAt: Date.now(),
    });
    app.store.store("__vault_tree__", Y.encodeStateAsUpdate(treeDoc));
    docA.destroy();
    docB.destroy();
    treeDoc.destroy();

    // 4. Trigger one-way plaintext Markdown export (with EXPORT_INCLUDE_BLOBS=false default)
    const expRes = await fetch(`${base}/admin/export`, { method: "POST", headers: authHeaders }).then((r) => r.json());
    assert.equal(expRes.ok, true);
    assert.equal(expRes.stats.notes, 1);
    assert.equal(expRes.stats.attachments, 1);

    const exportedMd = fs.readFileSync(path.join(exportDir, "Work/Demo/Hello.md"), "utf8");
    assert.match(exportedMd, /platforms:/);
    assert.match(exportedMd, /Line from Device B/);

    // 5. Stop server cleanly and verify offline rebuild restores BOTH notes and manifest-tracked binary attachments
    await app.close();
    const rebuilt = await rebuildFromMarkdown(exportDir, dataDir, { force: true });
    assert.equal(rebuilt.notes, 1);
    assert.equal(rebuilt.binaries, 1);
    assert.equal(rebuilt.manifestBinariesRestored, 1);
    assert.ok(fs.existsSync(path.join(dataDir, "yjs-sync.sqlite")));
  } finally {
    try { await app.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
