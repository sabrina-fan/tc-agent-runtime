import { z } from 'zod';
import { MultiRagError, multiRagHash, multiRagScopeDigest, multiRagSourceKeys } from './multi-rag-contract.js';
import type {
  Candidate,
  ModelRouteInput,
  MultiRagContext,
  ModelRouteDecision,
  SourceAdapters,
  SourceKey,
  SourceStatus,
} from './multi-rag-contract.js';
import { definitions, lookupCandidates, lookupSchema } from './multi-rag-tools.js';
import { lookupTool } from './reply-lookup-tools.js';
import type { LookupTool } from './reply-lookup-tools.js';
import { traceAsync } from './trace.js';

const finishSchema = z
  .object({
    needsKnowledge: z.boolean(),
    intentQueries: z.array(z.string().trim().min(1).max(500)).max(3).optional(),
  })
  .strict();
const batchLimit = 4,
  callLimit = 8;
export const lookupCallSchema = z.object({ name: z.string().min(1).max(80), args: z.unknown() }).strict();
export type LookupCall = z.infer<typeof lookupCallSchema>;
export type LookupDefinition = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};
export type DecideLookup = (
  input: ModelRouteInput & {
    observations: { name: string; args: unknown; result: unknown; round: number }[];
    remainingCalls: number;
    remainingRounds: number;
  },
  tools: LookupDefinition[],
  signal: AbortSignal,
) => Promise<LookupCall[]>;
type Recall = Awaited<ReturnType<typeof lookupCandidates>>;
export async function runReplyToolLoop(
  input: ModelRouteInput,
  context: MultiRagContext,
  adapters: SourceAdapters,
  business: Record<string, LookupTool>,
  decide: DecideLookup,
  assertCurrent: () => void,
  signal: AbortSignal,
) {
  const tools = new Map(Object.entries(business));
  const hits = new Map<SourceKey, { query: string; rows: Recall[] }>();
  const failures = new Map<SourceKey, MultiRagError>();
  const previews: { adapter: SourceAdapters[SourceKey]; row: Candidate }[] = [];
  const calls: { name: string; args: unknown; result: unknown; round: number }[] = [];
  const audit: { name: string; round: number }[] = [];
  const seen = new Set<string>();
  const checkPreviews = async (s: AbortSignal) => {
    s.throwIfAborted();
    assertCurrent();
    return (await Promise.all(previews.map(({ adapter, row }) => adapter.revalidate(row, s)))).every(Boolean);
  };
  for (const source of multiRagSourceKeys) {
    const adapter = adapters[source];
    if (adapter.key !== source || adapter.scopeDigest !== multiRagScopeDigest(context, source))
      throw new MultiRagError('MULTI_RAG_ADAPTER_INVALID');
    tools.set(
      'search-' + source,
      lookupTool(definitions[source].description, lookupSchema, async ({ query, topK }, s) => {
        const previous = hits.get(source) ?? { query, rows: [] };
        hits.set(source, previous);
        const slot = previous.rows.length;
        previous.rows.push({ status: 'not_ready', candidates: [] });
        const childSignal = AbortSignal.any([s, AbortSignal.timeout(15000)]);
        let result: Recall;
        try {
          result = await lookupCandidates(adapter, query, topK ?? 10, childSignal);
        } catch (error) {
          s.throwIfAborted();
          const temporary =
            childSignal.aborted ||
            (error instanceof MultiRagError &&
              ['timeout', 'network', 'unavailable', 'rate_limit'].includes(error.reason ?? ''));
          if (!temporary) throw error;
          failures.set(
            source,
            error instanceof MultiRagError
              ? error
              : new MultiRagError('MULTI_RAG_TIMEOUT', { stage: 'recall', reason: 'timeout', retryable: true }),
          );
          result = { status: 'unavailable', candidates: [] };
        }
        const priorIds = new Set(
          previous.rows.flatMap(r => r.candidates.map(c => multiRagHash([c.sourceId, c.version, c.childId]))),
        );
        const newHits = result.candidates.filter(
          c => !priorIds.has(multiRagHash([c.sourceId, c.version, c.childId])),
        ).length;
        previous.rows[slot] = result;
        const sample = result.candidates.slice(0, 3);
        previews.push(...sample.map(row => ({ adapter, row })));
        return {
          status: result.status,
          count: result.candidates.length,
          newHits,
          excerpts: sample.map(row => ({ title: row.title, text: Array.from(row.text).slice(0, 300).join('') })),
        };
      }),
    );
  }
  const finishName = 'finishLookup';
  const finish = lookupTool(
    '已有足够信息、需向用户澄清或需人工时结束取数。可列最多三个独立诉求供最终答复。',
    finishSchema,
    async () => ({}),
  );
  tools.set(finishName, finish);
  const specs: LookupDefinition[] = [...tools].map(([name, tool]) => ({
    type: 'function',
    function: { name, description: tool.description, parameters: tool.parameters },
  }));
  let stop: z.infer<typeof finishSchema> | undefined;
  let rounds = 0;
  let repeated = false;
  for (; rounds < batchLimit && calls.length < callLimit && !stop;) {
    if (!(await checkPreviews(signal))) throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
    const batch = await decide(
      { ...input, observations: calls, remainingCalls: callLimit - calls.length, remainingRounds: batchLimit - rounds },
      specs,
      signal,
    );
    rounds++;
    assertCurrent();
    signal.throwIfAborted();
    const parsed = z
      .array(lookupCallSchema)
      .min(1)
      .max(callLimit - calls.length)
      .parse(batch)
      .map(call => {
        const tool = tools.get(call.name);
        if (!tool) throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', { stage: 'route', reason: 'tool_call' });
        return { name: call.name, tool, args: tool.parse(call.args) };
      });
    if (parsed.some(c => c.name === finishName)) {
      if (parsed.length !== 1)
        throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', { stage: 'route', reason: 'tool_call' });
      stop = finishSchema.parse(parsed[0].args);
      break;
    }
    const batchStop = new AbortController();
    const batchSignal = AbortSignal.any([signal, batchStop.signal]);
    let executed = false;
    const executeCall = async ({ name, tool, args }: (typeof parsed)[number]) => {
      assertCurrent();
      batchSignal.throwIfAborted();
      const key = multiRagHash([name, args]);
      if (seen.has(key)) return { name, args, round: rounds, result: { status: 'already_requested' } };
      seen.add(key);
      executed = true;
      audit.push({ name, round: rounds });
      const result = await traceAsync(
        'lookup.' + name,
        { step: rounds },
        () => tool.run(args, batchSignal),
        batchSignal,
      );
      assertCurrent();
      batchSignal.throwIfAborted();
      return { name, args, result, round: rounds };
    };
    try {
      if (parsed.every(call => call.name.startsWith('search-')))
        calls.push(...(await Promise.all(parsed.map(executeCall))));
      else for (const call of parsed) calls.push(await executeCall(call));
    } finally {
      batchStop.abort();
    }
    if (!executed) {
      repeated = true;
      break;
    }
  }
  const decision: ModelRouteDecision = {
    needsKnowledge: hits.size > 0 || (stop?.needsKnowledge ?? true),
    supplements: [...hits].map(([source, { query }]) => ({ source, query })),
    ...(stop?.intentQueries?.length ? { intentQueries: stop.intentQueries } : {}),
  };
  // Merge distinct searches of one source by rank, preserving the twenty-candidate source budget.
  const recalls: PromiseSettledResult<Recall>[] = [];
  for (const [source, { rows }] of hits) {
    const unique = new Map<string, Candidate>();
    for (const row of rows.flatMap(r => r.candidates).sort((a, b) => a.rank - b.rank)) {
      const id = multiRagHash([row.sourceId, row.version, row.childId]);
      const previous = unique.get(id);
      if (
        previous &&
        multiRagHash([previous.text, previous.parentText, previous.parentId, previous.title, previous.locator]) !==
          multiRagHash([row.text, row.parentText, row.parentId, row.title, row.locator])
      )
        throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
      if (!previous) unique.set(id, row);
    }
    const status: SourceStatus = rows.some(r => r.status === 'denied')
      ? 'denied'
      : (rows.find(r => r.status === 'ready')?.status ?? rows[0].status);
    const failure = failures.get(source);
    if (status === 'unavailable' && failure) recalls.push({ status: 'rejected', reason: failure });
    else
      recalls.push({
        status: 'fulfilled',
        value: { status, candidates: status === 'ready' ? [...unique.values()].slice(0, 20) : [] },
      });
  }
  return {
    decision,
    recalls,
    rounds,
    audit,
    stopReason: stop ? 'finished' : repeated ? 'repeated' : 'budget',
    revalidate: checkPreviews,
  };
}
