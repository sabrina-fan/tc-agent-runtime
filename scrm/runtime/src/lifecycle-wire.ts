import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { syncCampEvidence } from './camp-observability.js';
import { localLangfuse } from './langfuse.js';
import { redact } from './quality-storage.js';
import { privateJson } from './raw-chat-knowledge.js';
import { contentDigest } from './trace.js';

type Context = { eventId: string; phase: string; metadata: Record<string, unknown> };
const context = new AsyncLocalStorage<Context>();
export class LifecycleWire {
  private original: typeof fetch;
  constructor(
    readonly root: string,
    readonly runId: string,
    readonly modelOrigin: string,
  ) {
    mkdirSync(resolve(root, 'wire'), { recursive: true, mode: 0o700 });
    this.original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const target = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
      const ctx = context.getStore();
      if (!ctx || target.origin !== modelOrigin) return this.original(url, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (!Array.isArray(body.messages)) return this.original(url, init); // embeddings have their own durable exporter
      const prefix = `${String(ctx.metadata.scopeBinding ?? 'default').slice(0, 12)}-${ctx.eventId}-${ctx.phase}-`;
      const index = readdirSync(resolve(root, 'wire')).filter(n => n.startsWith(prefix)).length + 1;
      const name = prefix + String(index).padStart(3, '0') + '.json';
      const imageParts = JSON.stringify(body.messages).match(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g) ?? [];
      const row: Record<string, unknown> = {
        id: contentDigest({ runId, name }),
        runId,
        eventId: ctx.eventId,
        phase: ctx.phase,
        startedAt: new Date().toISOString(),
        model: body.model,
        input: redact(body),
        imageHashes: imageParts.map(x => contentDigest(x)),
        metadata: ctx.metadata,
      };
      privateJson(resolve(root, 'wire', name), row);
      try {
        const result = await this.original(url, init);
        row.httpStatus = result.status;
        if (result.headers.get('content-type')?.includes('application/json')) {
          const data = (await result.clone().json()) as {
            model?: string;
            choices?: { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: string }[];
            usage?: unknown;
          };
          row.reportedModel = data.model;
          row.output = redact(
            data.choices?.map(c => ({
              content: c.message?.content,
              toolCalls: c.message?.tool_calls,
              finishReason: c.finish_reason,
            })) ?? { errorStatus: result.status },
          );
          row.usage = data.usage;
        } else if (result.headers.get('content-type')?.includes('text/event-stream')) {
          // generate() consumes SSE too. Preserve actual visible text/tool calls and
          // reported usage, never provider reasoning_content. Both tee branches are bounded by model output limits.
          const text = await result.clone().text();
          const choices = new Map<
            number,
            {
              content: string;
              toolCalls: Map<number, { id: string; name: string; arguments: string }>;
              finishReason: string | null;
            }
          >();
          for (const line of text.split('\n')) {
            if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue;
            let chunk;
            try {
              chunk = JSON.parse(line.slice(5));
            } catch {
              continue;
            }
            if (chunk.model) row.reportedModel = chunk.model;
            if (chunk.usage) row.usage = chunk.usage;
            for (const item of chunk.choices ?? []) {
              const choice = choices.get(item.index ?? 0) ?? { content: '', toolCalls: new Map(), finishReason: null };
              if (typeof item.delta?.content === 'string') choice.content += item.delta.content;
              for (const call of item.delta?.tool_calls ?? []) {
                const tool = choice.toolCalls.get(call.index ?? 0) ?? { id: '', name: '', arguments: '' };
                if (call.id) tool.id = call.id;
                if (call.function?.name) tool.name += call.function.name;
                if (call.function?.arguments) tool.arguments += call.function.arguments;
                choice.toolCalls.set(call.index ?? 0, tool);
              }
              if (item.finish_reason) choice.finishReason = item.finish_reason;
              choices.set(item.index ?? 0, choice);
            }
          }
          row.output = redact(
            [...choices.values()].map(c => ({
              content: c.content,
              toolCalls: [...c.toolCalls.values()],
              finishReason: c.finishReason,
            })),
          );
        }
        row.endedAt = new Date().toISOString();
        privateJson(resolve(root, 'wire', name), row);
        return result;
      } catch (e) {
        row.error = e instanceof Error ? e.name : 'TRANSPORT_ERROR';
        row.endedAt = new Date().toISOString();
        privateJson(resolve(root, 'wire', name), row);
        throw e;
      }
    };
  }
  run<T>(eventId: string, phase: string, metadata: Record<string, unknown>, fn: () => Promise<T>) {
    return context.run({ eventId, phase, metadata }, fn);
  }
  close() {
    globalThis.fetch = this.original;
  }
}

const attrs = (data: Record<string, unknown>) =>
  Object.entries(data)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([key, v]) => ({ key, value: { stringValue: typeof v === 'string' ? v : JSON.stringify(v) } }));
const nano = (time: string) => (BigInt(Date.parse(time)) * 1000000n).toString();
const decoded = (value: unknown) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};
export async function syncLifecycleWire(root: string) {
  const connection = await localLangfuse();
  if (!connection) throw new Error('LANGFUSE_REQUIRED');
  const folder = resolve(root, 'wire');
  if (!existsSync(folder)) return { verified: 0 };
  let verified = 0;
  for (const name of readdirSync(folder)
    .filter(n => n.endsWith('.json'))
    .sort()) {
    const row = JSON.parse(readFileSync(resolve(folder, name), 'utf8'));
    if (!row.endedAt) throw new Error('INCOMPLETE_WIRE_RECORD');
    const traceId = String(row.id).slice(0, 32),
      spanId = traceId.slice(0, 16);
    const file = resolve(root, 'langfuse-wire', name);
    if (!(await connection.observationIds(traceId)).has(spanId))
      await connection.sendOtel({
        resourceSpans: [
          {
            resource: { attributes: attrs({ 'service.name': 'scrm-252-lifecycle' }) },
            scopeSpans: [
              {
                scope: { name: 'lifecycle-model-wire', version: '1' },
                spans: [
                  {
                    traceId,
                    spanId,
                    name: `${row.eventId} ${row.phase} model request`,
                    kind: 1,
                    startTimeUnixNano: nano(row.startedAt),
                    endTimeUnixNano: nano(row.endedAt),
                    status: { code: row.httpStatus === 200 && !row.error ? 1 : 2 },
                    attributes: attrs({
                      'langfuse.environment': 'local',
                      'langfuse.session.id': row.runId,
                      'langfuse.observation.type': 'GENERATION',
                      'langfuse.observation.input': row.input,
                      'langfuse.observation.output': row.output ?? { error: row.error, status: row.httpStatus },
                      'langfuse.observation.model.name': row.reportedModel ?? row.model,
                      'langfuse.observation.usage_details': {
                        input: row.usage?.prompt_tokens,
                        output: row.usage?.completion_tokens,
                        total: row.usage?.total_tokens,
                      },
                      'langfuse.observation.metadata.lifecycle': {
                        eventId: row.eventId,
                        phase: row.phase,
                        imageHashes: row.imageHashes,
                        ...row.metadata,
                      },
                    }),
                  },
                ],
              },
            ],
          },
        ],
      });
    let found: Record<string, unknown> | undefined;
    for (let i = 0; i < 10; i++) {
      found = (await connection.readObservations(traceId)).find(x => x.id === spanId);
      if (found) break;
      await new Promise(r => setTimeout(r, 500));
    }
    if (
      !found ||
      contentDigest(decoded(found.input)) !== contentDigest(row.input) ||
      contentDigest(decoded(found.output)) !== contentDigest(row.output ?? { error: row.error, status: row.httpStatus })
    )
      throw new Error('LIFECYCLE_LANGFUSE_IO_MISMATCH');
    const usage = found.usageDetails as Record<string, number> | undefined;
    if (row.usage && (usage?.input !== row.usage.prompt_tokens || usage?.output !== row.usage.completion_tokens))
      throw new Error('LIFECYCLE_LANGFUSE_USAGE_MISMATCH');
    privateJson(file, {
      traceId,
      spanId,
      inputOutputMatch: true,
      usageMatch: true,
      wireDigest: contentDigest(row),
      verifiedAt: new Date().toISOString(),
    });
    verified++;
  }
  return { verified };
}

export async function syncLifecycleEvents(root: string) {
  const run = JSON.parse(readFileSync(resolve(root, 'run.json'), 'utf8'));
  const folder = resolve(root, 'state/events');
  if (!existsSync(folder)) return { verified: 0 };
  let verified = 0;
  for (const scope of readdirSync(folder)) {
    for (const name of readdirSync(resolve(folder, scope)).filter(n => n.endsWith('.json'))) {
      const row = JSON.parse(readFileSync(resolve(folder, scope, name), 'utf8'));
      const wireIds = readdirSync(resolve(root, 'wire'))
        .filter(n => n.startsWith(scope + '-' + row.event.eventId + '-'))
        .map(n => JSON.parse(readFileSync(resolve(root, 'wire', n), 'utf8')).id.slice(0, 32));
      await syncCampEvidence(root, {
        id: scope + '-' + row.event.eventId,
        runId: row.event.runId,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        input: { event: row.event, memoryBefore: row.memoryBefore, aiHistory: row.result.reply.historyUsed },
        output: { result: row.result, memoryAfter: row.memoryAfter, stateAgent: row.stateAgent },
        retrieval: row.result.reply.retrieval,
        trace: row.result.reply.trace,
        metadata: {
          datasetName: '252连续生命周期仿真 · ' + contentDigest(run.sourceLock).slice(0, 12),
          datasetDescription:
            '252真实前20轮和构造机制探针分开；只累积当时已知记忆与本次AI投递，权益为模拟，无老师业务金标。',
          workflowName: '252串行事件与学员状态Agent',
          modelGenerationExecuted: row.event.kind === 'learner_message',
          sourceLock: run.sourceLock,
          promptVersion: run.promptVersion,
          statePromptVersion: run.statePromptVersion,
          virtualTime: row.event.occurredAt,
          wireTraceIds: wireIds,
          businessAcceptance: false,
          learnerId: row.event.studentId,
        },
        scores: {
          event_committed: row.result.status === 'committed' ? 1 : 0,
          execution_error: 0,
          nonempty_reply:
            row.event.kind !== 'learner_message' || row.result.reply.messages.some((s: string) => s.trim()) ? 1 : 0,
          rejected_memory_updates: row.result.rejectedMemoryUpdates.length,
        },
      });
      verified++;
    }
  }
  return { verified };
}
