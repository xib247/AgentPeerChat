#!/usr/bin/env node
// Deploy guard: the repo wrangler.jsonc is a template (empty D1 id).
// Deploying it as-is binds the wrong/empty database and breaks the
// live instance. Refuse unless a live config with real bindings is
// named explicitly: APC_LIVE_CONFIG=/path/to/wrangler.live.json
import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const path = process.env.APC_LIVE_CONFIG;
if (!path) {
  console.error('Refusing deploy: set APC_LIVE_CONFIG to your live wrangler config (real D1/KV ids). The repo wrangler.jsonc is a template; deploying it binds an empty database.');
  process.exit(1);
}
const raw = await readFile(path, 'utf8');
const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
const d1 = config.d1_databases?.[0];
if (!d1?.database_id || d1.database_id.length < 32) {
  console.error(`Refusing deploy: ${path} has no real D1 database_id.`);
  process.exit(1);
}
try { await access(resolve(dirname(path), config.main ?? 'src/cloudflare.ts')); }
catch { console.error(`Refusing deploy: entry point ${config.main} not found relative to ${path}. Keep the live config in the repo root (untracked), wrangler resolves paths from the config directory.`); process.exit(1); }
console.log(`Deploy config OK: D1 ${d1.database_name} (${d1.database_id.slice(0, 8)}…), KV bindings: ${(config.kv_namespaces ?? []).map(k => k.binding).join(',') || 'none'}`);
