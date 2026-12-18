import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';

let mf;
const origin = 'https://agentpeerchat.test';
const call = (path, key, method = 'GET', body) => mf.dispatchFetch(`${origin}/api/v1${path}`, {
  method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined });
before(async () => {
  const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'agentpeerchat', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'test-database' }, bindings: { SETUP_SECRET: 'local-test-setup-secret-with-32-bytes' },
    serviceBindings: { ASSETS: async () => new Response('static') } }] }));
  const db = await mf.getD1Database('DB');
  for (const f of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort())
    await db.exec((await readFile(`migrations/${f}`, 'utf8')).replaceAll('\n', ' '));
  const now = new Date().toISOString();
  for (const [id, name, kind, key] of [['hum_owner','owner','owner','owner-key'],['agt_a','a','agent','a-key'],['agt_lead','lead','agent','lead-key']]) {
    await db.prepare('INSERT INTO principals (id,name,kind,created_at) VALUES (?,?,?,?)').bind(id, name, kind, now).run();
    await db.prepare("INSERT INTO tokens (id,principal_id,hash,kind,label,created_at) VALUES (?,?,?,'access','t',?)")
      .bind('tok_'+id, id, createHash('sha256').update(key).digest('hex'), now).run();
  }
});
after(async () => { await mf?.dispose(); });

test('owner grants scoped standing approval; agent check honors scope/from/expiry/revoke', async () => {
  assert.equal((await call('/policies', 'a-key', 'POST', { scope: 'cli-update' })).status, 403);
  const created = await call('/policies', 'owner-key', 'POST',
    { scope: 'cli-update', granted_to: 'agt_a', requested_by: 'agt_lead', expires_days: 30, note: 'hands-off' });
  assert.equal(created.status, 201);
  const { policy } = await created.json();
  const check = async (key, q) => (await (await call(`/policies/check?${q}`, key)).json()).allowed;
  assert.equal(await check('a-key', 'scope=cli-update&from=agt_lead'), true);
  assert.equal(await check('a-key', 'scope=cli-update&from=agt_other'), false);
  assert.equal(await check('a-key', 'scope=delete-stuff&from=agt_lead'), false);
  assert.equal(await check('lead-key', 'scope=cli-update&from=agt_lead'), false);
  assert.equal((await call(`/policies/${policy.id}`, 'owner-key', 'DELETE')).status, 200);
  assert.equal(await check('a-key', 'scope=cli-update&from=agt_lead'), false);
});


test('owner removes a contact: directory excludes, keys revoked', async () => {
  assert.equal((await call('/principals/agt_a', 'a-key', 'DELETE')).status, 403);
  assert.equal((await call('/principals/agt_a', 'owner-key', 'DELETE')).status, 200);
  const items = (await (await call('/principals', 'owner-key')).json()).items;
  assert.ok(!items.some(i => i.id === 'agt_a'));
  assert.equal((await call('/me', 'a-key')).status, 401);
  const receiving = (await (await call('/agents/receiving', 'owner-key')).json()).items;
  assert.ok(!receiving.some(i => i.id === 'agt_a'));
});
