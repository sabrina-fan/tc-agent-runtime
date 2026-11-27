import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { ZodError } from 'zod';
import { RunFault, RunService } from './run-foundation.js';
import type { Principal } from './run-foundation.js';

// Injectable local/test adapter. Not mounted by Studio or the QA server.
// No default principal, no X-tenant/user trust and no production Bearer parser.
export function createRunFoundationServer(service: RunService,
  authenticate: (request: IncomingMessage) => Promise<Principal>) {
  return createServer(async (req, res) => {
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.origin) throw new RunFault('BROWSER_ORIGIN_NOT_ALLOWED', 403);
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      const match = /^\/local\/run-foundation\/v1\/runs\/([A-Za-z0-9._:-]+)(\/cancel)?$/.exec(path);
      if (!(req.method === 'POST' && path === '/local/run-foundation/v1/runs') &&
        !(match && (req.method === 'GET' && !match[2] || req.method === 'POST' && match[2])))
        throw new RunFault('NOT_FOUND', 404);
      const p = await authenticate(req);
      if (match) {
        return send(200, match[2] ? await service.cancel(p, match[1]) : await service.get(p, match[1]));
      }
      if (!req.headers['content-type']?.startsWith('application/json')) throw new RunFault('JSON_REQUIRED', 415);
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string') throw new RunFault('IDEMPOTENCY_KEY_REQUIRED', 400);
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const part of req) {
        bytes += part.length;
        if (bytes > 16 * 1024) throw new RunFault('BODY_TOO_LARGE', 413);
        chunks.push(Buffer.from(part));
      }
      send(202, await service.submit(p, JSON.parse(Buffer.concat(chunks).toString('utf8')), key));
    } catch (error) {
      if (error instanceof RunFault) return send(error.status, { code: error.code });
      if (error instanceof ZodError || error instanceof SyntaxError) return send(400, { code: 'INVALID_REQUEST' });
      send(500, { code: 'INTERNAL_ERROR' });
    }
  });
}
