// Operator-shared files in KV. Upload is operator-side only
// (wrangler kv key put with metadata + expirationTtl); this route is
// download-only for whoever holds the unguessable token link.
// Key: file:<token>; metadata: { filename, contentType, oneTime? }. oneTime shares are
// deleted after the first successful GET (HEAD does not consume).
import type { Env } from './types';

const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

export async function fileDownload(request: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  if (!env.FILES) return new Response('File sharing is not configured on this instance.', { status: 404 });
  const token = url.pathname.slice('/files/'.length);
  if (!TOKEN.test(token)) return new Response('Not found', { status: 404 });
  const { value, metadata } = await env.FILES.getWithMetadata<{ filename?: string; contentType?: string; oneTime?: boolean }>(
    `file:${token}`, 'arrayBuffer');
  if (!value) return new Response('Not found', { status: 404 });
  if (metadata?.oneTime && request.method === 'GET') {
    // Body is already in memory; delete before responding so the link
    // is dead by the time the download completes. KV is eventually
    // consistent, so a concurrent second GET may still slip through.
    const deletion = env.FILES.delete(`file:${token}`).catch(() => {});
    if (ctx) ctx.waitUntil(deletion); else await deletion;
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
