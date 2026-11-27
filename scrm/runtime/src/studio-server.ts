import { createNodeServer } from '@mastra/deployer/server';
import { mastra } from './mastra/index.js';
import { createQaServer } from './server.js';
import { closeStudioRag, initializeStudioKnowledge } from './rag-studio-api.js';
import { loadUnifiedReplyResources, isUnifiedReplyReady } from './unified-reply.js';
import { flushRuntimeObservability } from './runtime-observability.js';

// Serve the existing Studio build and native Mastra APIs without a second dev
// bundling pass. Application sources and the quality worker live in this process.
if (process.env.SCRM_FOUR_SOURCE_RAG !== '0') {
  const preflight = await loadUnifiedReplyResources();
  try {
    const stats = await preflight.store.stats();
    if (!isUnifiedReplyReady(stats)) throw new Error('INDEX_NOT_READY');
    await preflight.preflightResources?.(stats);
    console.log(JSON.stringify({ service: 'scrm-unified-preflight', ready: true, modelRequests: 0 }));
  } finally {
    await preflight.store.close();
  }
}
if (process.env.SCRM_FOUR_SOURCE_RAG !== '0' || process.env.NODE_ENV === 'production') {
  await initializeStudioKnowledge();
}
await createNodeServer(mastra, { tools: {}, studio: true, isDev: process.env.NODE_ENV !== 'production' });
const api = createQaServer();
api.listen(Number(process.env.SCRM_QA_PORT ?? 12082), '127.0.0.1');
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const timeout = setTimeout(() => process.exit(1), 10000);
  timeout.unref();
  try {
    api.close();
    await closeStudioRag();
    // 先等待四源在途导出，再关闭 Mastra 观测，避免正常停机截断尾部节点。
    await flushRuntimeObservability();
    await mastra.observability.shutdown();
    await mastra.getStorage()?.close();
    clearTimeout(timeout);
    process.exit(0);
  } catch {
    clearTimeout(timeout);
    process.exit(1);
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void shutdown());
if (process.send) {
  process.on('message', message => {
    if ((message as { type?: string } | null)?.type === 'scrm-local-shutdown') void shutdown();
  });
  process.once('disconnect', () => void shutdown());
}
console.log(JSON.stringify({ service: 'scrm-studio-quality', host: '127.0.0.1', port: mastra.getServer()?.port }));
