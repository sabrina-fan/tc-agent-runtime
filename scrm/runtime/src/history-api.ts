import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerApiRoute } from '@mastra/core/server';
import { ZodError } from 'zod';
import { historyMediaResponse } from './history-media.js';
import { HistoryError, historyConversation, historyOverview, searchHistory } from './history-search.js';

const web = new URL('../web/history/', import.meta.url);
const tokens = new URL('../../../packages/playground-ui/', import.meta.url);
const assets = new Map([
  ['app.js', ['text/javascript; charset=utf-8', new URL('app.js', web)]],
  ['media.js', ['text/javascript; charset=utf-8', new URL('media.js', web)]],
  ['styles.css', ['text/css; charset=utf-8', new URL('styles.css', web)]],
]);
function studioTokens() {
  return ['colors', 'status', 'surfaces', 'typography', 'scale']
    .map(name =>
      readFileSync(new URL(`theme/${name}.css`, tokens), 'utf8').replace(/@theme(?: inline)?\s*\{/gu, ':root {'),
    )
    .join('\n');
}

export function historyApiRoutes() {
  let active = 0;
  return [
    registerApiRoute('/history', {
      method: 'GET',
      handler: async c => {
        c.header('Cache-Control', 'no-store');
        c.header(
          'Content-Security-Policy',
          "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; media-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        );
        return c.html(readFileSync(new URL('index.html', web), 'utf8'));
      },
    }),
    registerApiRoute('/history/design-system', {
      method: 'GET',
      handler: async c => c.html(readFileSync(new URL('design-system.html', web), 'utf8')),
    }),
    registerApiRoute('/history/assets/:name', {
      method: 'GET',
      handler: async c => {
        const name = c.req.param('name');
        c.header('Cache-Control', 'no-store');
        c.header('X-Content-Type-Options', 'nosniff');
        if (name === 'tokens.css') return c.body(studioTokens(), 200, { 'Content-Type': 'text/css; charset=utf-8' });
        const asset = assets.get(name);
        if (!asset) return c.json({ code: 'NOT_FOUND' }, 404);
        return c.body(readFileSync(fileURLToPath(asset[1]!), 'utf8'), 200, { 'Content-Type': String(asset[0]) });
      },
    }),
    registerApiRoute('/internal/history/v1/*', {
      method: 'ALL',
      handler: async c => {
        c.header('Cache-Control', 'no-store');
        c.header('X-Content-Type-Options', 'nosniff');
        const url = new URL(c.req.url),
          origin = c.req.header('origin');
        if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return c.json({ code: 'LOCAL_ONLY' }, 403);
        if (origin && origin !== url.origin) return c.json({ code: 'ORIGIN_NOT_ALLOWED' }, 403);
        const path = url.pathname.split('/internal/history/v1/')[1] ?? '';
        try {
          const media = /^media\/(m-[a-f0-9]{20})$/u.exec(path);
          if (media && (c.req.method === 'GET' || c.req.method === 'HEAD'))
            return historyMediaResponse(c.req.raw, media[1]!);
          if (c.req.method === 'GET' && path === 'overview') return c.json(await historyOverview());
          const match = /^conversations\/([FZ]\d{2,3})$/u.exec(path);
          if (c.req.method === 'GET' && match)
            return c.json(
              await historyConversation({
                caseId: match[1],
                fragmentId: url.searchParams.get('fragmentId'),
                ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor') } : {}),
              }),
            );
          if (c.req.method !== 'POST' || path !== 'search') return c.json({ code: 'NOT_FOUND' }, 404);
          if (c.req.header('x-scrm-history') !== '1') return c.json({ code: 'HISTORY_HEADER_REQUIRED' }, 403);
          if (!c.req.header('content-type')?.startsWith('application/json'))
            return c.json({ code: 'JSON_REQUIRED' }, 415);
          if (active >= 2) return c.json({ code: 'HISTORY_BUSY' }, 429);
          active++;
          try {
            if (Number(c.req.header('content-length')) > 32768) return c.json({ code: 'BODY_TOO_LARGE' }, 413);
            const text = await c.req.text();
            if (Buffer.byteLength(text) > 32768) return c.json({ code: 'BODY_TOO_LARGE' }, 413);
            return c.json(await searchHistory(JSON.parse(text)));
          } finally {
            active--;
          }
        } catch (error) {
          if (error instanceof ZodError || error instanceof SyntaxError)
            return c.json({ code: 'INVALID_REQUEST' }, 400);
          if (error instanceof HistoryError) return c.json({ code: error.code }, error.status);
          return c.json({ code: 'HISTORY_UNAVAILABLE' }, 503);
        }
      },
    }),
  ];
}
