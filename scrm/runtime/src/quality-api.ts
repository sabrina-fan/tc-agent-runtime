import { registerApiRoute } from '@mastra/core/server';
import { ZodError, z } from 'zod';
import { agentIdSchema } from './agent-profiles.js';
import { evalCaseIdSchema, suiteIdSchema } from './course-eval-core.js';
import { reviewedOutcomeSchema } from './quality-contract.js';
import { QualityService, QualityError } from './quality-service.js';

const reviewSchema = z
  .object({
    caseId: z.union([evalCaseIdSchema, z.string().regex(/^D\d{3}$/u)]),
    verdict: z.enum(['confirmed', 'corrected', 'insufficient']),
    reason: z.string().trim().min(1).max(2000),
    outcome: reviewedOutcomeSchema.optional(),
  })
  .strict();
export function qualityApiRoutes(options: ConstructorParameters<typeof QualityService>[1] = {}) {
  return [
    registerApiRoute('/internal/quality/v1/*', {
      method: 'ALL',
      createHandler: async ({ mastra }) => {
        const service = new QualityService(mastra, options);
        return async c => {
          c.header('Cache-Control', 'no-store');
          c.header('X-Content-Type-Options', 'nosniff');
          const url = new URL(c.req.url);
          const origin = c.req.header('origin');
          if (origin && origin !== url.origin) return c.json({ code: 'ORIGIN_NOT_ALLOWED' }, 403);
          if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return c.json({ code: 'LOCAL_ONLY' }, 403);
          const path = url.pathname.split('/internal/quality/v1/')[1] ?? '';
          const method = c.req.method;
          try {
            if (method === 'GET' && path === 'overview') return c.json(await service.overview());
            if (method === 'GET' && path === 'datasets') return c.json(await service.customDatasets());
            const dataset = /^datasets\/([^/]+)\/cases$/u.exec(path);
            if (method === 'GET' && dataset)
              return c.json(await service.previewDataset(decodeURIComponent(dataset[1]), agentIdSchema.parse(url.searchParams.get('agentId'))));
            const suite = /^suites\/([^/]+)\/cases$/u.exec(path);
            if (method === 'GET' && suite)
              return c.json(
                await service.preview(
                  suiteIdSchema.parse(suite[1]),
                  agentIdSchema.parse(url.searchParams.get('agentId')),
                ),
              );
            const batch = /^batches\/([a-f0-9-]{36})(?:\/(stop|reviews))?$/u.exec(path);
            if (method === 'GET' && batch && !batch[2]) return c.json(await service.get(batch[1]));
            if (method !== 'POST') return c.json({ code: 'NOT_FOUND' }, 404);
            if (c.req.header('x-scrm-quality') !== '1') return c.json({ code: 'QUALITY_HEADER_REQUIRED' }, 403);
            if (!c.req.header('content-type')?.startsWith('application/json'))
              return c.json({ code: 'JSON_REQUIRED' }, 415);
            const body = await c.req.text();
            if (Buffer.byteLength(body) > 98304) return c.json({ code: 'BODY_TOO_LARGE' }, 413);
            const input: unknown = JSON.parse(body);
            if (path === 'batches')
              return c.json(await service.start(input, c.req.header('idempotency-key') ?? ''), 202);
            if (batch?.[2] === 'stop') return c.json(await service.stop(batch[1]));
            if (batch?.[2] === 'reviews') {
              const review = reviewSchema.parse(input);
              return c.json(
                await service.review(batch[1], review.caseId, review.verdict, review.reason, review.outcome),
              );
            }
            return c.json({ code: 'NOT_FOUND' }, 404);
          } catch (error) {
            if (error instanceof ZodError || error instanceof SyntaxError)
              return c.json({ code: 'INVALID_REQUEST' }, 400);
            if (error instanceof QualityError)
              return c.json({ code: error.code }, error.status as 400 | 404 | 409 | 422);
            return c.json({ code: 'QUALITY_UNAVAILABLE' }, 503);
          }
        };
      },
    }),
  ];
}
