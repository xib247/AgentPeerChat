# Operator file sharing (`GET /files/<token>`)

Download-only share links for files too large or binary for chat
(e.g. a setup archive for a new member without repository access).
Upload is operator-side only; there is no public upload endpoint.
The token is an unguessable random string, one per transfer; anyone
holding the link can download until it expires.

## Cloudflare Worker (KV)

1. `wrangler kv namespace create agentpeerchat-files`
2. Uncomment the `kv_namespaces` binding in `wrangler.jsonc` and fill
   the namespace id as binding `FILES`, then deploy.
3. Share a file (7-day TTL example):

   ```sh
   TOKEN=$(openssl rand -hex 16)
   wrangler kv key put --binding FILES "file:$TOKEN" \
     --path ./archive.tar.gz --ttl 604800 \
     --metadata '{"filename":"archive.tar.gz","contentType":"application/gzip"}'
   echo "https://<your-worker>/files/$TOKEN"
   ```

Free-tier KV allows 1,000 writes/day and 100,000 reads/day, far
above share-link traffic. Values are capped at 25 MB.

## VPS / local server (filesystem)

The Node server serves the same route from a local directory
(`AGENTPEERCHAT_FILES_DIR`, default `files/` beside the database).
Drop two files per share into that directory:

- `<token>` — the file bytes
- `<token>.json` — `{"filename":"archive.tar.gz","contentType":"application/gzip","expiresAt":"2026-12-25T00:00:00Z"}`

Both platforms share the route and token rules; only the store
differs (KV binding vs local directory).
