import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { rawChatRoot } from './raw-chat-knowledge.js';

const kindSchema = z.enum(['image', 'video', 'voice']);
const assetSchema = z.object({
  kind: kindSchema,
  file: z.string().regex(/^[a-f0-9]{64}\.(?:jpg|png|gif|webp|mp4|mp3)$/u),
  mime: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'audio/mpeg']),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  duration: z.number().positive().optional(),
});
const manifestSchema = z.object({
  version: z.literal('history-media-v1'),
  corpusDigest: z.string().length(64),
  messages: z.record(
    z.string(),
    z.object({
      kind: kindSchema,
      status: z.enum(['ready', 'pending', 'unavailable']),
      assetId: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
      reason: z.string().optional(),
    }),
  ),
  assets: z.record(z.string(), assetSchema),
});
const membershipSchema = z.object({
  corpusDigest: z.string(),
  conversations: z.array(z.object({ messages: z.array(z.object({ id: z.string(), type: z.string() })) })),
});
type Manifest = z.infer<typeof manifestSchema>;
let cached: { key: string; manifest: Manifest; members: Map<string, string> } | undefined;

function mediaManifest() {
  const root = rawChatRoot(),
    path = resolve(root, 'media-index.json'),
    sourcePath = resolve(root, 'history-source.json');
  if (!existsSync(path)) return undefined;
  const a = statSync(path),
    b = statSync(sourcePath),
    c = statSync(resolve(root, 'index.json'));
  const key = `${root}:${a.mtimeMs}:${a.size}:${b.mtimeMs}:${b.size}:${c.mtimeMs}:${c.size}`;
  if (cached?.key === key) return cached;
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const membership = membershipSchema.parse(JSON.parse(readFileSync(sourcePath, 'utf8')));
  const index = z
    .object({ corpusDigest: z.string() })
    .parse(JSON.parse(readFileSync(resolve(root, 'index.json'), 'utf8')));
  if (manifest.corpusDigest !== index.corpusDigest || membership.corpusDigest !== index.corpusDigest)
    throw new Error('MEDIA_VERSION_MISMATCH');
  cached = {
    key,
    manifest,
    members: new Map(membership.conversations.flatMap(c => c.messages.map(m => [m.id, m.type]))),
  };
  return cached;
}

function resolvedAsset(messageId: string) {
  const value = mediaManifest(),
    item = value?.manifest.messages[messageId];
  if (!value || !item || value.members.get(messageId) !== item.kind) return undefined;
  const asset = item.assetId ? value.manifest.assets[item.assetId] : undefined;
  if (item.status !== 'ready' || !asset || asset.kind !== item.kind) return { item };
  const mimeMatches =
    asset.kind === 'image'
      ? asset.mime.startsWith('image/')
      : asset.kind === 'video'
        ? asset.mime === 'video/mp4'
        : asset.mime === 'audio/mpeg';
  if (!mimeMatches) throw new Error('MEDIA_KIND_MISMATCH');
  const root = realpathSync(resolve(rawChatRoot(), 'media/assets'));
  const file = realpathSync(resolve(root, asset.file));
  if (!file.startsWith(root + sep) || dirname(file) !== root) throw new Error('MEDIA_PATH_INVALID');
  const info = statSync(file);
  if (!info.isFile() || info.size !== asset.bytes) throw new Error('MEDIA_FILE_INVALID');
  return { item, asset, file };
}

/** Viewer metadata only: does not change indexed text, chunks, query or embeddings. */
export function historyMessageMedia(message: { id: string; type: string }) {
  const type = kindSchema.safeParse(message.type);
  if (!type.success) return undefined;
  try {
    const found = resolvedAsset(message.id);
    if (!found) return { kind: type.data, status: 'unavailable', reason: 'not_synced' };
    if (found.item.kind !== type.data) return { kind: type.data, status: 'unavailable', reason: 'media_unavailable' };
    if (!('asset' in found) || !found.asset)
      return {
        kind: type.data,
        status: found.item.status === 'pending' ? 'pending' : 'unavailable',
        reason: found.item.reason === 'source_checksum_mismatch' ? 'checksum_mismatch' : 'source_unavailable',
      };
    return {
      kind: type.data,
      status: 'ready',
      url: `/internal/history/v1/media/${message.id}`,
      mime: found.asset.mime,
      bytes: found.asset.bytes,
      width: found.asset.width,
      height: found.asset.height,
      duration: found.asset.duration,
    };
  } catch {
    return { kind: type.data, status: 'unavailable', reason: 'media_unavailable' };
  }
}

/** Serve only scoped cached files. Never accept an external URL or arbitrary path. */
export function historyMediaResponse(request: Request, messageId: string): Response {
  const unavailable = () =>
    Response.json({ code: 'HISTORY_MEDIA_UNAVAILABLE' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (!/^m-[a-f0-9]{20}$/u.test(messageId)) return unavailable();
  let found;
  try {
    found = resolvedAsset(messageId);
  } catch {
    return unavailable();
  }
  if (!found || !('asset' in found) || !found.asset || !found.file) return unavailable();
  const { asset, file } = found,
    etag = `"${asset.sha256}"`;
  const headers = new Headers({
    'Content-Type': asset.mime,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'Content-Disposition': `inline; filename="${asset.file}"`,
  });
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  let start = 0,
    end = asset.bytes - 1,
    status = 200;
  const range = request.method === 'GET' ? request.headers.get('range') : null;
  const ifRange = request.headers.get('if-range');
  if (range && (!ifRange || ifRange === etag)) {
    const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
    if (!match || (!match[1] && !match[2])) {
      headers.set('Content-Range', `bytes */${asset.bytes}`);
      return new Response(null, { status: 416, headers });
    }
    if (!match[1]) start = Math.max(0, asset.bytes - Number(match[2]));
    else {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    }
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start > end ||
      start >= asset.bytes ||
      (!match[1] && Number(match[2]) === 0)
    ) {
      headers.set('Content-Range', `bytes */${asset.bytes}`);
      return new Response(null, { status: 416, headers });
    }
    status = 206;
    headers.set('Content-Range', `bytes ${start}-${end}/${asset.bytes}`);
  }
  headers.set('Content-Length', String(end - start + 1));
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  const reader = Readable.toWeb(createReadStream(file, { start, end })).getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (!(value instanceof Uint8Array)) throw new Error('MEDIA_STREAM_INVALID');
      controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status, headers });
}
