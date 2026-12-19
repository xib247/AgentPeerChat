// VPS realtime: WebSocket push parity with the Cloudflare Durable Object
// MailboxHub. Zero dependencies: minimal RFC6455 server framing (text
// send, ping/pong heartbeat, close). Streams are receive-only, exactly
// like the DO: any client text frame other than 'ping' closes 1008.
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export class RealtimeHub {
  constructor(database) { this.database = database; this.rooms = new Map(); }
  room(name) { if (!this.rooms.has(name)) this.rooms.set(name, new Set()); return this.rooms.get(name); }
  // NOTIFICATIONS binding shape used by the shared worker code.
  binding() {
    const hub = this;
    return { getByName(name) { return { async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/notify') { hub.notify(name); return new Response(null, { status: 204 }); }
      if (path === '/status') return Response.json(hub.status(name));
      if (path === '/wake') return Response.json({ queued: false });
      if (path.startsWith('/wake/')) return Response.json({ configured: false, verification: { state: 'unconfigured' } });
      return new Response(null, { status: 404 });
    } }; } };
  }
  status(name) {
    const now = Date.now();
    const sockets = [...(this.rooms.get(name) ?? [])].filter(s => !s.closed);
    const heartbeats = sockets.map(s => s.heartbeat).filter(Boolean);
    const latest = heartbeats.length ? Math.max(...heartbeats) : null;
    const state = !sockets.length ? 'disconnected'
      : latest !== null && now - latest < 120000 ? 'connected'
      : sockets.some(s => !s.heartbeat && now - s.connected < 120000) ? 'connecting' : 'stale';
    return { state, connections: sockets.length,
      last_heartbeat_at: latest === null ? null : new Date(latest).toISOString() };
  }
  closeAll() { for (const room of this.rooms.values()) for (const socket of room) socket.close(1001, 'Server closing'); }
  notify(name) {
    for (const socket of this.rooms.get(name) ?? []) socket.send(JSON.stringify({ type: 'mailbox_changed' }));
  }
  attach(name, socket, meta) {
    const room = this.room(name);
    if (room.size >= 8) { socket.close(4429, 'Too many connections'); return false; }
    Object.assign(socket, meta, { connected: Date.now(), heartbeat: null });
    room.add(socket);
    socket.onclose = () => room.delete(socket);
    socket.send(JSON.stringify({ type: 'ready' }));
    return true;
  }
  async claimTicket(ticket) {
    const hash = createHash('sha256').update(ticket).digest('hex');
    const row = await this.database.prepare(
      'DELETE FROM realtime_tickets WHERE hash = ? AND expires_at > ? RETURNING principal_id, token_id')
      .bind(hash, new Date().toISOString()).first();
    if (!row) return null;
    const valid = await this.database.prepare(`SELECT 1 AS ok FROM tokens t JOIN principals p ON p.id=t.principal_id
      WHERE t.id=? AND p.id=? AND p.kind='agent' AND p.active=1 AND t.kind='access' AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at>?)`).bind(row.token_id, row.principal_id, new Date().toISOString()).first();
    return valid ? row : null;
  }
  async sessionPrincipal(cookieHeader) {
    const match = /(?:^|;\s*)ag_session=([^;]+)/.exec(cookieHeader ?? '');
    if (!match) return null;
    const hash = createHash('sha256').update(decodeURIComponent(match[1])).digest('hex');
    return this.database.prepare(`SELECT p.id, t.id AS token_id FROM tokens t JOIN principals p ON p.id=t.principal_id
      WHERE t.hash=? AND t.kind='session' AND p.kind IN ('owner','human') AND p.active=1 AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at>?)`).bind(hash, new Date().toISOString()).first();
  }
}

function frame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = body.length < 126 ? Buffer.from([0x80 | opcode, body.length])
    : body.length < 65536 ? Buffer.from([0x80 | opcode, 126, body.length >> 8, body.length & 255])
    : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(body.length), 2); return h; })();
  return Buffer.concat([header, body]);
}

export function upgradeSocket(request, socket, head) {
  const key = request.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: apc-v1\r\n\r\n`);
  const ws = { closed: false, onclose: null,
    send(text) { if (!this.closed) socket.write(frame(1, text)); },
    close(code = 1000, reason = '') {
      if (this.closed) return; this.closed = true;
      const body = Buffer.alloc(2 + Buffer.byteLength(reason));
      body.writeUInt16BE(code); body.write(reason, 2);
      try { socket.end(frame(8, body)); } catch { socket.destroy(); }
      this.onclose?.();
    } };
  let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  const onData = chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f, masked = buffer[1] & 0x80;
      let length = buffer[1] & 0x7f, offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      const maskAt = offset; if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      let payload = buffer.subarray(offset, offset + length);
      if (masked) { const mask = buffer.subarray(maskAt, maskAt + 4);
        payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4])); }
      buffer = buffer.subarray(offset + length);
      if (opcode === 8) { ws.close(1000); return; }
      if (opcode === 9) { socket.write(frame(10, payload)); continue; }
      if (opcode === 1 && payload.toString() === 'ping') { ws.heartbeat = Date.now(); ws.send('pong'); continue; }
      ws.close(1008, 'Notification stream is receive-only'); return;
    }
  };
  socket.on('data', onData);
  socket.on('close', () => { if (!ws.closed) { ws.closed = true; ws.onclose?.(); } });
  socket.on('error', () => socket.destroy());
  if (buffer.length) onData(Buffer.alloc(0));
  return ws;
}
