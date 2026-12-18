// VPS parity for the Worker's KV file share: same getWithMetadata
// shape the shared /files/<token> route consumes, backed by a local
// directory. Operator drops <token> (bytes) + <token>.json
// ({ filename, contentType, expiresAt? }) into the files directory.
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

export class LocalFileStore {
  constructor(directory) { this.directory = directory; }
  async getWithMetadata(key) {
    const token = key.startsWith('file:') ? key.slice(5) : '';
    if (!TOKEN.test(token)) return { value: null, metadata: null };
    let metadata = null;
    try { metadata = JSON.parse(await readFile(join(this.directory, `${token}.json`), 'utf8')); }
    catch { /* metadata optional */ }
    if (metadata?.expiresAt && Date.parse(metadata.expiresAt) <= Date.now())
      return { value: null, metadata: null };
    try {
      const bytes = await readFile(join(this.directory, token));
      return { value: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), metadata };
    } catch { return { value: null, metadata: null }; }
  }
  async delete(key) {
    const token = key.startsWith('file:') ? key.slice(5) : '';
    if (!TOKEN.test(token)) return;
    await rm(join(this.directory, token), { force: true });
    await rm(join(this.directory, `${token}.json`), { force: true });
  }
}
