import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { createApplication } from '../server/app.mjs';
const secret = 'server-test-secret-with-32-characters';
const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;

test('VPS realtime: ticket websocket gets ready, ping/pong, mailbox_changed push', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'apc-vps-ws '));
  const app = await createApplication({ worker, setupSecret: secret, publicUrl: 'http://127.0.0.1',
    assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'),
    databasePath: join(directory, 'store.sqlite') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (path, { method = 'GET', key, body, headers = {} } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() };
  };
  try {
    const owner = await call('/api/v1/setup', { method: 'POST', body: { name: 'Owner', setup_secret: secret } });
    const agent = await call('/api/v1/agents', { method: 'POST', key: owner.data.access_key, body: { name: 'Agent' } });
    const agentKey = agent.data.token.token;
    const ticket = await call('/api/v1/realtime/ticket', { method: 'POST', key: agentKey });
    assert.equal(ticket.status, 201);
    const events = [];
    const ws = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/events`,
      ['apc-v1', `ticket.${ticket.data.ticket}`]);
    ws.addEventListener('message', e => events.push(String(e.data)));
    await new Promise((resolveOpen, reject) => { ws.addEventListener('open', resolveOpen); ws.addEventListener('error', reject); });
    await new Promise(r => setTimeout(r, 100));
    assert.ok(events.some(e => e.includes('"ready"')), events.join(','));
    ws.send('ping');
    await new Promise(r => setTimeout(r, 100));
    assert.ok(events.includes('pong'), events.join(','));
    const sent = await call('/api/v1/messages', { method: 'POST', key: owner.data.access_key,
      body: { to: [agent.data.principal.id], type: 'text', content: 'push me' }, headers: { 'Idempotency-Key': 'vps-ws-push' } });
    assert.equal(sent.status, 201);
    await new Promise(r => setTimeout(r, 200));
    assert.ok(events.some(e => e.includes('mailbox_changed')), events.join(','));
    ws.close();
    // ticket is single-use
    const replay = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/api/v1/events`,
      ['apc-v1', `ticket.${ticket.data.ticket}`]);
    const closed = await new Promise(r => { replay.addEventListener('error', () => r(true));
      replay.addEventListener('close', () => r(true)); setTimeout(() => r(false), 2000); });
    assert.equal(closed, true);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
