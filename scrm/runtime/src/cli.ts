import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { publicRoutes } from './config.js';
import { runQa, QaError } from './qa.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agent: { type: 'string' },
    image: { type: 'string', multiple: true },
    api: { type: 'boolean', default: false },
    route: { type: 'string' },
    fallback: { type: 'string' },
    reference: { type: 'string' },
    thinking: { type: 'boolean', default: false },
    routes: { type: 'boolean', default: false },
    tokens: { type: 'string' },
  },
});
try {
  if (values.routes) console.log(JSON.stringify(publicRoutes(), null, 2));
  else {
    const question = positionals.join(' ');
    if (!question) throw new Error('用法：pnpm qa --route bailian-qwen-max "你的问题"；使用 --routes 查看路由');
    const input = {
      agentId: values.agent,
      question,
      images: (values.image ?? []).map(path => ({
        mediaType: { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[
          extname(path).toLowerCase()
        ],
        data: readFileSync(path).toString('base64'),
      })),
      routeId: values.route ?? process.env.SCRM_QA_DEFAULT_ROUTE ?? 'bailian-qwen-max',
      fallbackRouteId: values.fallback,
      referenceText: values.reference,
      thinking: values.thinking,
      maxOutputTokens: values.tokens ? Number(values.tokens) : undefined,
    };
    // Studio owns the observability database while it runs; --api reuses that process.
    const result = values.api ? await answerViaApi(input) : await runQa(input, { learnerQaLoop: {} });
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(
    JSON.stringify(
      error instanceof QaError ? { code: error.code, attempts: error.attempts } : { code: 'INVALID_REQUEST' },
    ),
  );
  process.exitCode = 1;
}

async function answerViaApi(input: unknown) {
  const port = z.coerce
    .number()
    .int()
    .min(12000)
    .max(15999)
    .parse(process.env.SCRM_QA_PORT ?? 12082);
  const response: Response = await fetch(`http://127.0.0.1:${port}/local/qa/v1/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(65000),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new QaError(
      typeof result.code === 'string' && /^[A-Z_]+$/u.test(result.code) ? result.code : 'QA_API_FAILED',
      result.retryable === true,
      Array.isArray(result.attempts) ? result.attempts : [],
    );
  }
  return result;
}
