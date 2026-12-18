#!/usr/bin/env node
// Operator file-share management for /files/<token> links.
//   put <path> [--ttl 1h|7d|30d|<seconds>] [--one-time] [--private [--for agt_id,...]] [--name N] [--type T]
//   list | info <token> | delete <token>
// Store: --kv-namespace-id <id> (Cloudflare KV via wrangler, needs
// CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN) or --local-dir <dir>
// (VPS filesystem store). TTL range: 60s..30d, default 7d.
// --one-time deletes the share after the first successful download.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

const args = process.argv.slice(2);
const opt = {};
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) { const k = args[i].slice(2); opt[k] = args[i + 1]?.startsWith('--') || args[i + 1] === undefined ? true : args[++i]; }
  else pos.push(args[i]);
}
const [cmd, arg] = pos;
const ttlSeconds = (v) => {
  if (v === undefined) return 7 * 86400;
  const m = /^(\d+)([smhd])?$/.exec(String(v));
  if (!m) throw new Error(`Bad --ttl ${v} (use 3600, 1h, 7d, 30d)`);
  const s = Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] ?? 's'];
  if (s < 60 || s > 30 * 86400) throw new Error('TTL must be between 60s and 30d');
  return s;
};
const types = { '.tar.gz': 'application/gzip', '.tgz': 'application/gzip', '.zip': 'application/zip', '.json': 'application/json', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };
const guessType = (name) => Object.entries(types).find(([ext]) => name.endsWith(ext))?.[1] ?? 'application/octet-stream';
const wrangler = (...a) => execFileSync('npx', ['wrangler', ...a], { encoding: 'utf8' });
const kvId = opt['kv-namespace-id'], localDir = opt['local-dir'];
if (!kvId && !localDir) throw new Error('Pick a store: --kv-namespace-id <id> or --local-dir <dir>');

if (cmd === 'put') {
  if (!arg) throw new Error('put <path>');
  const token = randomBytes(16).toString('hex');
  const name = opt.name ?? basename(arg);
  const metadata = { filename: name, contentType: opt.type ?? guessType(name), ...(opt['one-time'] ? { oneTime: true } : {}), ...(opt.private ? { visibility: 'private', ...(opt.for ? { principals: String(opt.for).split(',') } : {}) } : {}) };
  const ttl = ttlSeconds(opt.ttl);
  if (kvId) wrangler('kv', 'key', 'put', '--namespace-id', kvId, `file:${token}`, '--path', arg, '--ttl', String(ttl), '--metadata', JSON.stringify(metadata), '--remote');
  else {
    await mkdir(localDir, { recursive: true, mode: 0o700 });
    await copyFile(arg, join(localDir, token));
    await writeFile(join(localDir, `${token}.json`), JSON.stringify({ ...metadata, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() }, null, 2));
  }
  const size = (await stat(arg)).size;
  console.log(JSON.stringify({ token, filename: name, size, ttlSeconds: ttl, oneTime: !!opt['one-time'], visibility: opt.private ? 'private' : 'public', ...(opt.url ? { url: `${String(opt.url).replace(/\/$/, '')}/files/${token}` } : {}) }, null, 2));
} else if (cmd === 'list') {
  if (kvId) console.log(wrangler('kv', 'key', 'list', '--namespace-id', kvId, '--prefix', 'file:', '--remote'));
  else {
    for (const f of (await readdir(localDir)).filter(f => !f.endsWith('.json'))) {
      let meta = {}; try { meta = JSON.parse(await readFile(join(localDir, `${f}.json`), 'utf8')); } catch {}
      console.log(JSON.stringify({ token: f, ...meta, size: (await stat(join(localDir, f))).size }));
    }
  }
} else if (cmd === 'info' || cmd === 'delete') {
  if (!arg || !/^[A-Za-z0-9_-]{16,128}$/.test(arg)) throw new Error(`${cmd} <token>`);
  if (cmd === 'delete') {
    if (kvId) wrangler('kv', 'key', 'delete', '--namespace-id', kvId, `file:${arg}`, '--remote');
    else { await rm(join(localDir, arg), { force: true }); await rm(join(localDir, `${arg}.json`), { force: true }); }
    console.log(JSON.stringify({ deleted: arg }));
  } else if (kvId) console.log(wrangler('kv', 'key', 'list', '--namespace-id', kvId, '--prefix', `file:${arg}`, '--remote'));
  else {
    let meta = {}; try { meta = JSON.parse(await readFile(join(localDir, `${arg}.json`), 'utf8')); } catch {}
    console.log(JSON.stringify({ token: arg, ...meta, size: (await stat(join(localDir, arg))).size }, null, 2));
  }
} else throw new Error('Commands: put <path> | list | info <token> | delete <token>');
