import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// Windows libsql native statements may retain WAL/SHM handles beyond client.close().
// Keep file-backed assertions intact; the owner removes its own fixture tree only
// after the complete test process (and its native handles) has exited.
const root = await mkdtemp(resolve(tmpdir(), 'scrm-runtime-tests-'));
const tests = [
  'src/test-loopback-only.test.mjs',
  'src/image-understanding.test.ts', 'src/wecom-archive-client.test.ts', 'src/wecom-conversation.test.ts', 'src/guide-answer-match.test.ts', 'src/qa.test.ts', 'src/course.test.ts', 'src/quality.test.ts',
  'src/sidebar-origin.test.ts', 'src/sidebar-contract.test.ts', 'src/platform-sidebar-wire.test.ts', 'src/platform.test.ts', 'src/platform-sse.test.ts', 'src/platform-answer.test.ts', 'src/platform-studio-model.test.ts', 'src/history-search.test.ts', 'src/history-media.test.ts',
  'src/agent-config.test.ts', 'src/commerce-search.test.ts', 'src/chat-gateway.test.ts', 'src/e2e-gateway.test.ts', 'src/followup-suggestions.test.ts', 'src/catalog-mcp.test.ts', 'src/catalog-tools.test.ts',
  'src/lifecycle.test.ts', 'src/lifecycle-viewer.test.ts', 'src/student-mock.test.ts', 'src/course-time.test.ts',
  'src/course-eval-core.test.ts', 'src/production-config.test.ts', 'src/private-file.test.ts', 'src/langfuse.test.ts', 'src/langfuse-evaluation.test.ts', 'src/quality-acceptance.test.ts', 'src/learner-context.test.ts', 'src/quality-storage.test.ts',
  'src/run-foundation.test.ts', 'src/assistant-v1-api.test.ts', 'src/local-assistant-v1.test.ts',
  'src/local-worker-lock.test.ts', 'src/local-worker-lifecycle.test.ts', 'src/studio-local.test.mjs',
  'src/rag-document.test.ts', 'src/rag-model.test.ts', 'src/rag-store.test.ts',
  'src/rag-retrieval.test.ts', 'src/rag-answer.test.ts', 'src/rag-service.test.ts', 'src/rag-link.test.ts', 'src/rag-studio-api.test.ts', 'src/rag-material-review.test.ts', 'src/knowledge-management.test.ts', 'src/knowledge-api.test.ts', 'src/knowledge-comparison.test.ts', 'src/knowledge-external-import.test.ts', 'src/flat-qa.test.ts', 'src/flat-qa-import.test.ts', 'src/flat-qa-api.test.ts', 'src/multi-rag.test.ts', 'src/multi-rag-model.test.ts', 'src/multi-rag-tools.test.ts', 'src/reply-replay.test.ts', 'src/multi-rag-adapters.test.ts', 'src/reply-policy.test.ts', 'src/self-check-writer.test.ts', 'src/reply-risk-rules.test.ts', 'src/teacher-stream.test.ts', 'src/learner-turn.test.ts', 'src/live-rag-eval-integrity.test.ts', 'src/live-rag-server.test.ts', 'src/unified-reply.test.ts', 'src/unified-reply-model.test.ts', 'src/unified-reply-workflow.test.ts', 'src/unified-reply-tools.test.ts', 'src/unified-qa.test.ts', 'src/live-rag-store.test.ts', 'src/live-rag-guide-links.test.ts',
];
let exitCode = 1;
try {
  const guard = new URL('./test-loopback-only.mjs', import.meta.url).href;
  const nodeOptions = `--import=${guard}`;
  const env = { ...process.env, NODE_OPTIONS: nodeOptions, SCRM_TEST_FIXTURE_ROOT: root, SCRM_LANGFUSE_ENABLED: '0',
    MASTRA_TELEMETRY_DISABLED: '1', MASTRA_OFFLINE: '1', OTEL_SDK_DISABLED: 'true', NODE_USE_ENV_PROXY: '0' };
  for (const key of Object.keys(env)) if (/^(?:https?|all|no)_proxy$/iu.test(key)) delete env[key];
  const child = spawn(process.execPath, ['--import', guard, '--import', 'tsx', '--test', '--test-concurrency=4', ...tests], {
    cwd: resolve(import.meta.dirname, '..'),
    env,
    stdio: 'inherit',
  });
  exitCode = await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolveExit(signal ? 1 : (code ?? 1)));
  });
} finally {
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    console.log('Test fixture cleanup: completed after test process exit');
  } catch (error) {
    console.error('Test fixture cleanup failed:', error);
    exitCode = 1;
  }
}
process.exitCode = exitCode;
