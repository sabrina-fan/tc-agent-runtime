import { publishLangfuseResult } from './langfuse-evaluation.js';
import type { QualityBatch } from './quality-contract.js';

const id = process.argv[2];
if (!id || !/^[a-f0-9-]{36}$/u.test(id)) throw new Error('BATCH_ID_REQUIRED');
const response = await fetch(
  `http://127.0.0.1:${process.env.SCRM_STUDIO_PORT ?? 12083}/internal/quality/v1/batches/${id}`,
);
if (!response.ok) throw new Error('BATCH_NOT_AVAILABLE');
const batch = (await response.json()) as QualityBatch;
if (['queued', 'running', 'stop_requested'].includes(batch.status)) throw new Error('BATCH_STILL_RUNNING');
let synced = 0;
for (const result of batch.results) {
  if (await publishLangfuseResult(batch, result)) synced++;
}
console.log(JSON.stringify({ batchId: id, results: batch.results.length, synced }));
if (synced !== batch.results.length) process.exitCode = 1;
