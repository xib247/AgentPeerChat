// Shared files: public bearer-link or private member-only.
// Key: file:<token>; metadata: { filename, contentType, oneTime?,
// visibility?, principals?, uploader? }.
// - GET /files/<token>          download (private: APC credential
//                               required, principals allowlist enforced)
// - POST /files                 authenticated upload; private by
//                               default, X-For: agt_id,... targets named
//                               members only; X-Visibility: public is
//                               owner-only; X-TTL seconds 60..30d
//                               (default 7d); X-One-Time: 1
// - DELETE /files/<token>       uploader or owner only
// Operator upload without the endpoint: scripts/file-share.mjs.
// oneTime shares delete after first successful GET (HEAD free).
import type { Env } from './types';
import { authenticate } from './security';

const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_BYTES = 25 * 1024 * 1024;
type Meta = { filename?: string; contentType?: string; oneTime?: boolean; visibility?: string; principals?: string[]; uploader?: string };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function identity(request: Request, env: Env) {
  try { return await authenticate(request, env); } catch { return null; }
}

export async function fileRoutes(request: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  if (!env.FILES) return new Response('File sharing is not configured on this instance.', { status: 404 });
  if (url.pathname === '/files' && request.method === 'POST') return upload(request, env, url);
  const token = url.pathname.slice('/files/'.length);
  if (!TOKEN.test(token)) return new Response('Not found', { status: 404 });
  if (request.method === 'DELETE') {
    const who = await identity(request, env);
    if (!who) return json({ error: 'unauthorized' }, 401);
    const { value, metadata } = await env.FILES.getWithMetadata<Meta>(`file:${token}`, 'arrayBuffer');
    if (!value) return json({ error: 'not_found' }, 404);
    if (who.principal.kind !== 'owner' && metadata?.uploader !== who.principal.id) return json({ error: 'forbidden' }, 403);
    await env.FILES.delete(`file:${token}`);
    await env.DB.prepare('DELETE FROM file_claims WHERE token = ?').bind(token).run().catch(() => {});
    await env.DB.prepare('UPDATE file_shares SET deleted_at = ? WHERE token = ?').bind(new Date().toISOString(), token).run().catch(() => {});
    return json({ deleted: token });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, POST, DELETE' } });
  const { value, metadata } = await env.FILES.getWithMetadata<Meta>(`file:${token}`, 'arrayBuffer');
  if (!value) return new Response('Not found', { status: 404 });
  if (metadata?.visibility === 'private') {
    const who = await identity(request, env);
    if (!who) return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
    if (metadata.principals?.length && !metadata.principals.includes(who.principal.id))
      return new Response('Forbidden', { status: 403 });
  }
  if (metadata?.oneTime && request.method === 'GET') {
    // Atomic claim in D1/SQLite: KV is eventually consistent, so the
    // delete alone cannot stop a concurrent second download. First
    // INSERT wins; the loser gets 404. Auth/allowlist already passed,
    // so a wrong member never consumes the share.
    const now = new Date();
    try {
      await env.DB.prepare('DELETE FROM file_claims WHERE expires_at <= ?').bind(now.toISOString()).run();
      await env.DB.prepare('INSERT INTO file_claims (token, claimed_at, expires_at) VALUES (?, ?, ?)')
        .bind(token, now.toISOString(), new Date(now.getTime() + 31 * 86400_000).toISOString()).run();
    } catch { return new Response('Not found', { status: 404 }); }
    const deletion = env.FILES.delete(`file:${token}`).catch(() => {});
    if (ctx) ctx.waitUntil(deletion); else await deletion;
  }
  if (request.method === 'GET') {
    const audit = env.DB.prepare('UPDATE file_shares SET downloads = downloads + 1, last_download_at = ? WHERE token = ?')
      .bind(new Date().toISOString(), token).run().catch(() => {});
    if (ctx) ctx.waitUntil(audit); else await audit;
  }
  const filename = (metadata?.filename || 'download').replace(/["\r\n]/g, '_');
  return new Response(request.method === 'HEAD' ? null : value, {
    headers: {
      'Content-Type': metadata?.contentType || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(value.byteLength),
      'Cache-Control': 'private, no-store',
    },
  });
}

export const quotaOf = (env: Env) => ({
  bytes: Number(env.FILE_QUOTA_BYTES) > 0 ? Number(env.FILE_QUOTA_BYTES) : 100 * 1024 * 1024,
  shares: Number(env.FILE_QUOTA_SHARES) > 0 ? Number(env.FILE_QUOTA_SHARES) : 50,
});
const activeWhere = "deleted_at IS NULL AND expires_at > ?";

async function upload(request: Request, env: Env, url: URL): Promise<Response> {
  const who = await identity(request, env);
  if (!who) return json({ error: 'unauthorized' }, 401);
  const visibility = request.headers.get('x-visibility') ?? 'private';
  if (!['private', 'public'].includes(visibility)) return json({ error: 'bad_visibility' }, 400);
  if (visibility === 'public' && who.principal.kind !== 'owner') return json({ error: 'public_is_owner_only' }, 403);
  const ttl = Number(request.headers.get('x-ttl') ?? 7 * 86400);
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 30 * 86400) return json({ error: 'ttl_must_be_60_to_2592000' }, 400);
  const principals = (request.headers.get('x-for') ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (principals.some(p => !/^[A-Za-z0-9_-]{3,128}$/.test(p))) return json({ error: 'bad_x_for' }, 400);
  const body = await request.arrayBuffer();
  if (!body.byteLength) return json({ error: 'empty_body' }, 400);
  if (body.byteLength > MAX_BYTES) return json({ error: 'too_large_max_25mb' }, 413);
  if (who.principal.kind !== 'owner') {
    const quota = quotaOf(env);
    const usage = await env.DB.prepare(
      `SELECT COUNT(*) AS shares, COALESCE(SUM(size),0) AS bytes FROM file_shares WHERE uploader = ? AND ${activeWhere}`)
      .bind(who.principal.id, new Date().toISOString()).first<{ shares: number; bytes: number }>();
    if ((usage?.shares ?? 0) >= quota.shares || (usage?.bytes ?? 0) + body.byteLength > quota.bytes)
      return json({ error: 'quota_exceeded', quota, usage }, 429);
  }
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const metadata: Meta = {
    filename: (request.headers.get('x-filename') || 'download').slice(0, 200),
    contentType: request.headers.get('content-type') || 'application/octet-stream',
    visibility, uploader: who.principal.id,
    ...(principals.length ? { principals } : {}),
    ...(request.headers.get('x-one-time') === '1' ? { oneTime: true } : {}),
  };
  await env.FILES!.put(`file:${token}`, body, { metadata, expirationTtl: ttl });
  const created = new Date();
  await env.DB.prepare(`INSERT INTO file_shares
    (token,uploader,filename,size,visibility,principals,one_time,created_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(token, who.principal.id, metadata.filename, body.byteLength, visibility,
      JSON.stringify(principals), metadata.oneTime ? 1 : 0, created.toISOString(),
      new Date(created.getTime() + ttl * 1000).toISOString()).run().catch(() => {});
  return json({ token, url: `${url.origin}/files/${token}`, visibility, principals, ttlSeconds: ttl, oneTime: !!metadata.oneTime }, 201);
}


export async function fileStats(env: Env): Promise<Response> {
  const now = new Date().toISOString();
  const totals = await env.DB.prepare(`SELECT COUNT(*) AS active_shares,
    COALESCE(SUM(size),0) AS active_bytes, COALESCE(SUM(downloads),0) AS downloads
    FROM file_shares WHERE ${activeWhere}`).bind(now).first();
  const members = (await env.DB.prepare(`SELECT p.id, p.name, p.kind,
    COUNT(f.token) AS active_shares, COALESCE(SUM(f.size),0) AS active_bytes,
    COALESCE(SUM(f.downloads),0) AS downloads
    FROM principals p LEFT JOIN file_shares f
      ON f.uploader = p.id AND f.deleted_at IS NULL AND f.expires_at > ?
    GROUP BY p.id ORDER BY active_bytes DESC, p.created_at`).bind(now).all()).results;
  const recent = (await env.DB.prepare(`SELECT token,uploader,filename,size,visibility,
    principals,one_time,downloads,created_at,expires_at,last_download_at,deleted_at
    FROM file_shares ORDER BY created_at DESC LIMIT 50`).all()).results;
  return json({ totals, quota: quotaOf(env), members, recent, cloudflare: await cfRequests(env), d1: await d1Usage(env) });
}

async function cfRequests(env: Env) {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID)
    return { configured: false, note: 'Set CF_ANALYTICS_TOKEN + CF_ACCOUNT_ID secrets to track Worker requests against the 100k/day free limit.' };
  const day = new Date(); day.setUTCHours(0, 0, 0, 0);
  const query = `query($account:String!,$start:Time!,$script:String!){
    viewer { accounts(filter:{accountTag:$account}) {
      workersInvocationsAdaptive(limit:1000, filter:{datetime_geq:$start, scriptName:$script}) { sum { requests } }
    } } }`;
  try {
    const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST', headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, start: day.toISOString(), script: env.CF_WORKER_NAME ?? 'agentpeerchat' } }) });
    const data: any = await response.json();
    const rows = data?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
    const requests = rows.reduce((n: number, r: any) => n + (r.sum?.requests ?? 0), 0);
    return { configured: true, requests_today_utc: requests, daily_limit: 100000, percent: Math.round(requests / 1000) / 10 };
  } catch { return { configured: true, error: 'analytics_unavailable' }; }
}

async function d1Usage(env: Env) {
  if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID)
    return { configured: false, note: 'Set CF_ANALYTICS_TOKEN + CF_ACCOUNT_ID to track D1 rows read/written against free limits.' };
  const day = new Date(); day.setUTCHours(0, 0, 0, 0);
  const query = `query($account:String!,$start:Time!){
    viewer { accounts(filter:{accountTag:$account}) {
      d1AnalyticsAdaptiveGroups(limit:1000, filter:{datetime_geq:$start}) { sum { rowsRead rowsWritten } }
    } } }`;
  try {
    const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST', headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, start: day.toISOString() } }) });
    const data: any = await response.json();
    const rows = data?.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
    const read = rows.reduce((n: number, r: any) => n + (r.sum?.rowsRead ?? 0), 0);
    const written = rows.reduce((n: number, r: any) => n + (r.sum?.rowsWritten ?? 0), 0);
    return { configured: true, rows_read_today_utc: read, rows_read_limit: 5000000,
      rows_read_percent: Math.round(read / 50000) / 10,
      rows_written_today_utc: written, rows_written_limit: 100000,
      rows_written_percent: Math.round(written / 1000) / 10 };
  } catch { return { configured: true, error: 'analytics_unavailable' }; }
}
