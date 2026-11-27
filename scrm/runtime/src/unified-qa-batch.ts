import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { routeIdSchema } from './config.js';
import { flushRuntimeObservability } from './runtime-observability.js';
import { getLocalUnifiedReplyService, unifiedReplyInputSchema } from './unified-reply.js';

// 显式执行入口：读取既有题集，绝不自动下载、抽样、评分或导入历史摘要。
const itemSchema = z.object({
  id: z.string().min(1).max(128), datasetItemId: z.string().min(1).max(256).optional(),
  input: unifiedReplyInputSchema,
}).strict();
const inputPath = process.env.BATCH_INPUT;
const outputPath = process.env.BATCH_OUTPUT;
if (!inputPath || !outputPath) throw new Error('BATCH_INPUT_AND_OUTPUT_REQUIRED');
const items = z.array(itemSchema).min(1).parse(JSON.parse(readFileSync(inputPath, 'utf8')));
if (new Set(items.map(item => item.id)).size !== items.length) throw new Error('BATCH_DUPLICATE_ID');
const concurrency = z.coerce.number().int().min(1).max(8).parse(process.env.BATCH_CONCURRENCY ?? '1');
const limit = z.coerce.number().int().min(1).max(items.length).parse(process.env.BATCH_LIMIT ?? items.length);
const route = routeIdSchema.parse(process.env.BATCH_ROUTE ?? 'bailian-qwen-max');
const association = process.env.BATCH_DATASET_ID || process.env.BATCH_EXPERIMENT_ID || process.env.BATCH_RUN_NAME;
const experiment = association ? z.object({ datasetId: z.string().min(1), runId: z.string().min(1), runName: z.string().min(1) }).parse({
  datasetId: process.env.BATCH_DATASET_ID, runId: process.env.BATCH_EXPERIMENT_ID, runName: process.env.BATCH_RUN_NAME,
}) : undefined;
if (experiment && items.slice(0, limit).some(item => !item.datasetItemId)) throw new Error('BATCH_DATASET_ITEM_REQUIRED');
if (experiment && process.env.SCRM_LANGFUSE_ENABLED !== '1') throw new Error('BATCH_LANGFUSE_REQUIRED');
const execute = await getLocalUnifiedReplyService(route);
const queue = items.slice(0, limit);
const results: unknown[] = new Array(queue.length);
let next = 0;
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (;;) {
    const index = next++;
    const item = queue[index];
    if (!item) return;
    try {
      const result = await execute(item.input, { tenantId: 'local-development', actorId: 'local-quality:batch',
        // 受控本地评测：仅为实验样例附带问答，证据正文与凭证仍不采集。
        ...(experiment ? { experiment: { ...experiment, itemId: item.datasetItemId!, captureContent: true } } : {}),
      });
      results[index] = { id: item.id, status: result.status, body: result.body };
    } catch (error) {
      results[index] = { id: item.id, status: 0, error: error instanceof Error ? error.name : 'UNKNOWN' };
    }
    writeFileSync(outputPath, JSON.stringify(results.filter(Boolean), null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ event: 'batch.progress', finished: results.filter(Boolean).length, limit, status: results[index] && (results[index] as { status: number }).status }));
  }
}));
const telemetry = await flushRuntimeObservability();
console.log(JSON.stringify({ event: 'batch.done', total: results.length, telemetry }));
if (telemetry.failures) process.exitCode = 1;
