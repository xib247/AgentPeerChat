import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

let mf, kv;
const origin = 'https://agentpeerchat.test';
before(async () => {
  const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'agentpeerchat', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'test-database' }, kvNamespaces: { FILES: 'test-files' }, bindings: { SETUP_SECRET: 'local-test-setup-secret-with-32-bytes', FILE_QUOTA_BYTES: '64', FILE_QUOTA_SHARES: '2' },
    serviceBindings: { ASSETS: async () => new Response('static assets') } }] }));
  kv = await mf.getKVNamespace('FILES');
  const db = await mf.getD1Database('DB');
  for (const f of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort())
    await db.exec((await readFile(`migrations/${f}`, 'utf8')).replaceAll('\n', ' '));
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO principals (id,name,kind,created_at) VALUES ('agt_member','member','agent',?)").bind(now).run();
  await db.prepare("INSERT INTO principals (id,name,kind,created_at) VALUES ('hum_owner','owner','owner',?)").bind(now).run();
  await db.prepare("INSERT INTO tokens (id,principal_id,hash,kind,label,created_at) VALUES ('tok0','hum_owner',?,'access','test',?)")
    .bind(createHash('sha256').update('owner-secret-key').digest('hex'), now).run();
  await db.prepare("INSERT INTO principals (id,name,kind,created_at) VALUES ('agt_other','other','agent',?)").bind(now).run();
  await db.prepare("INSERT INTO tokens (id,principal_id,hash,kind,label,created_at) VALUES ('tok2','agt_other',?,'access','test',?)")
    .bind(createHash('sha256').update('other-secret-key').digest('hex'), now).run();
  await db.prepare("INSERT INTO tokens (id,principal_id,hash,kind,label,created_at) VALUES ('tok1','agt_member',?,'access','test',?)")
    .bind(createHash('sha256').update('member-secret-key').digest('hex'), now).run();
  await kv.put('file:tok_private0123456789', 'secret-bytes', { metadata: { filename: 's.txt', visibility: 'private' } });
  await kv.put('file:tok_privatefor0123456', 'for-bytes', { metadata: { filename: 's.txt', visibility: 'private', principals: ['agt_other'] } });
  await kv.put('file:tok_onetime0123456789', 'once', { metadata: { filename: 'once.txt', oneTime: true } });
  await kv.put('file:tok_0123456789abcdef', 'hello-bytes', { metadata: { filename: 'a.tar.gz', contentType: 'application/gzip' } });
});
after(async () => { await mf?.dispose(); });

test('file download by token with metadata headers', async () => {
  const r = await mf.dispatchFetch(`${origin}/files/tok_0123456789abcdef`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'hello-bytes');
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="a.tar.gz"');
  assert.equal(r.headers.get('content-type'), 'application/gzip');
});
test('unknown or malformed token is 404, POST is 405', async () => {
  assert.equal((await mf.dispatchFetch(`${origin}/files/tok_ffffffffffffffff`)).status, 404);
  assert.equal((await mf.dispatchFetch(`${origin}/files/short`)).status, 404);
  assert.equal((await mf.dispatchFetch(`${origin}/files/tok_0123456789abcdef`, { method: 'POST' })).status, 405);
});

test('VPS LocalFileStore parity: bytes, metadata, expiry, traversal', async () => {
  const { LocalFileStore } = await import('../server/files.mjs');
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'apc-files-'));
  await writeFile(join(dir, 'tok_0123456789abcdef'), 'vps-bytes');
  await writeFile(join(dir, 'tok_0123456789abcdef.json'), JSON.stringify({ filename: 'b.tar.gz', contentType: 'application/gzip' }));
  await writeFile(join(dir, 'tok_expired0123456789'), 'old');
  await writeFile(join(dir, 'tok_expired0123456789.json'), JSON.stringify({ expiresAt: '2020-01-01T00:00:00Z' }));
  const store = new LocalFileStore(dir);
  const hit = await store.getWithMetadata('file:tok_0123456789abcdef');
  assert.equal(Buffer.from(hit.value).toString(), 'vps-bytes');
  assert.equal(hit.metadata.filename, 'b.tar.gz');
  assert.equal((await store.getWithMetadata('file:tok_expired0123456789')).value, null);
  assert.equal((await store.getWithMetadata('file:../../etc/passwd')).value, null);
});

test('one-time share: HEAD does not consume, first GET deletes', async () => {
  assert.equal((await mf.dispatchFetch(`${origin}/files/tok_onetime0123456789`, { method: 'HEAD' })).status, 200);
  const first = await mf.dispatchFetch(`${origin}/files/tok_onetime0123456789`);
  assert.equal(first.status, 200); assert.equal(await first.text(), 'once');
  assert.equal((await mf.dispatchFetch(`${origin}/files/tok_onetime0123456789`)).status, 404);
});

test('private share: 401 without credential, 200 with member key, 403 outside allowlist', async () => {
  assert.equal((await mf.dispatchFetch(`${origin}/files/tok_private0123456789`)).status, 401);
  assert.equal((await mf.dispatchFetch(`${origin}/files/tok_private0123456789`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  const ok = await mf.dispatchFetch(`${origin}/files/tok_private0123456789`, { headers: { Authorization: 'Bearer member-secret-key' } });
  assert.equal(ok.status, 200); assert.equal(await ok.text(), 'secret-bytes');
  assert.equal((await mf.dispatchFetch(`${origin}/files/tok_privatefor0123456`, { headers: { Authorization: 'Bearer member-secret-key' } })).status, 403);
});

test('peer upload targeted at one member: only that member can download', async () => {
  const up = await mf.dispatchFetch(`${origin}/files`, { method: 'POST',
    headers: { Authorization: 'Bearer member-secret-key', 'Content-Type': 'text/plain', 'X-Filename': 'for-other.txt', 'X-For': 'agt_other', 'X-TTL': '3600' },
    body: 'for-other-only' });
  assert.equal(up.status, 201);
  const { url } = await up.json();
  assert.equal((await mf.dispatchFetch(url)).status, 401);
  assert.equal((await mf.dispatchFetch(url, { headers: { Authorization: 'Bearer member-secret-key' } })).status, 403);
  const ok = await mf.dispatchFetch(url, { headers: { Authorization: 'Bearer other-secret-key' } });
  assert.equal(ok.status, 200); assert.equal(await ok.text(), 'for-other-only');
  // uploader can delete; target cannot
  assert.equal((await mf.dispatchFetch(url, { method: 'DELETE', headers: { Authorization: 'Bearer other-secret-key' } })).status, 403);
  assert.equal((await mf.dispatchFetch(url, { method: 'DELETE', headers: { Authorization: 'Bearer member-secret-key' } })).status, 200);
  assert.equal((await mf.dispatchFetch(url, { headers: { Authorization: 'Bearer other-secret-key' } })).status, 404);
});
test('anonymous upload and agent public upload are refused', async () => {
  assert.equal((await mf.dispatchFetch(`${origin}/files`, { method: 'POST', body: 'x' })).status, 401);
  assert.equal((await mf.dispatchFetch(`${origin}/files`, { method: 'POST',
    headers: { Authorization: 'Bearer member-secret-key', 'X-Visibility': 'public' }, body: 'x' })).status, 403);
});

test('one-time concurrent downloads: exactly one wins', async () => {
  await kv.put('file:tok_race0123456789abc', 'race', { metadata: { filename: 'r.txt', oneTime: true } });
  const [a, b] = await Promise.all([
    mf.dispatchFetch(`${origin}/files/tok_race0123456789abc`),
    mf.dispatchFetch(`${origin}/files/tok_race0123456789abc`)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 404]);
});

test('quota per member, owner exempt, stats owner-only with per-member table data', async () => {
  const put = (key, body) => mf.dispatchFetch(`${origin}/files`, { method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'X-Filename': 'q.txt' }, body });
  assert.equal((await put('member-secret-key', 'x'.repeat(40))).status, 201);
  assert.equal((await put('member-secret-key', 'x'.repeat(40))).status, 429);
  assert.equal((await put('owner-secret-key', 'x'.repeat(200))).status, 201);
  assert.equal((await mf.dispatchFetch(`${origin}/api/v1/files/stats`, { headers: { Authorization: 'Bearer member-secret-key' } })).status, 403);
  const stats = await (await mf.dispatchFetch(`${origin}/api/v1/files/stats`, { headers: { Authorization: 'Bearer owner-secret-key' } })).json();
  assert.equal(stats.quota.bytes, 64);
  const member = stats.members.find(m => m.id === 'agt_member');
  assert.equal(member.active_shares, 1); assert.equal(member.active_bytes, 40);
  assert.ok(stats.totals.active_bytes >= 240);
  assert.equal(stats.cloudflare.configured, false);
});
