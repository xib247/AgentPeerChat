import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let mf, kv;
const origin = 'https://agentpeerchat.test';
before(async () => {
  const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'agentpeerchat', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'test-database' }, kvNamespaces: { FILES: 'test-files' }, bindings: { SETUP_SECRET: 'local-test-setup-secret-with-32-bytes' },
    serviceBindings: { ASSETS: async () => new Response('static assets') } }] }));
  kv = await mf.getKVNamespace('FILES');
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
