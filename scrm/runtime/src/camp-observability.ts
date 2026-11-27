import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { localLangfuse } from './langfuse.js';
import { redact } from './quality-storage.js';
import { privateJson } from './raw-chat-knowledge.js';
import { contentDigest } from './trace.js';

export type CampEvidence = {
  id: string;
  runId: string;
  startedAt: string;
  endedAt: string;
  input: unknown;
  output: unknown;
  metadata: Record<string, unknown>;
  expectedHistoricalReply?: string;
  retrieval?: unknown;
  generation?: { input: unknown; output: unknown; model: string; usage?: Record<string, number>; error?: string };
  scores: Record<string, number>;
  trace?: unknown;
};
const attributes = (value: Record<string, unknown>) =>
  Object.entries(value)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([key, value]) => ({
      key,
      value: { stringValue: typeof value === 'string' ? value : JSON.stringify(value) },
    }));
const nano = (value: string) => (BigInt(Date.parse(value)) * 1000000n).toString();
const decoded = (value: unknown) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};
const datasets = new Map<string, Promise<{ id: string; name: string }>>();
const options = { timeoutInSeconds: 15, maxRetries: 0 };
export async function syncCampEvidence(directory: string, evidence: CampEvidence) {
  const connection = await localLangfuse();
  if (!connection) throw new Error('LANGFUSE_REQUIRED');
  const exporter = connection.createExporter();
  try {
    const client = exporter.client!;
    const datasetName = String(
      evidence.metadata.datasetName ?? `251案例辅助252留出回放 · ${String(evidence.metadata.testDigest).slice(0, 12)}`,
    );
    let created = datasets.get(datasetName);
    if (!created) {
      created = client.api.datasets
        .create(
          {
            name: datasetName,
            description:
              typeof evidence.metadata.datasetDescription === 'string'
                ? evidence.metadata.datasetDescription
                : '252单学员历史消息逐段回放，固定251完整案例库排序前20。历史老师答复仅供对照；无业务通过率金标，不是前瞻时间留出。',
            metadata: evidence.metadata,
          },
          options,
        )
        .then(d => ({ id: d.id, name: d.name }));
      datasets.set(datasetName, created);
    }
    const dataset = await created;
    const itemId = contentDigest({ datasetName, caseId: evidence.id });
    const clean = redact(evidence) as CampEvidence;
    await client.api.datasetItems.create(
      {
        id: itemId,
        datasetName,
        input: clean.input,
        expectedOutput: { historicalTeacherReply: clean.expectedHistoricalReply, approvedGold: false },
        metadata: { caseId: evidence.id, learnerId: evidence.metadata.learnerId, camp: '252' },
      },
      options,
    );
    const traceId = contentDigest({ runId: evidence.runId, caseId: evidence.id }).slice(0, 32),
      spanId = traceId.slice(0, 16);
    const common = {
      'langfuse.environment': 'local',
      'langfuse.session.id': evidence.runId,
      'langfuse.experiment.id': evidence.runId,
      'langfuse.experiment.name': String(evidence.metadata.workflowName ?? '251 RAG Top20 → 252学员回放'),
      'langfuse.experiment.dataset.id': dataset.id,
      'langfuse.experiment.item.id': itemId,
      'langfuse.experiment.item.root_observation_id': spanId,
      'langfuse.experiment.item.expected_output': {
        historicalTeacherReply: clean.expectedHistoricalReply,
        approvedGold: false,
      },
      'langfuse.experiment.metadata.runtimeManifest': clean.metadata,
    };
    const base = {
      traceId,
      kind: 1,
      startTimeUnixNano: nano(evidence.startedAt),
      endTimeUnixNano: nano(evidence.endedAt),
      status: { code: evidence.scores.execution_error ? 2 : 1 },
    };
    const spans: unknown[] = [
      {
        ...base,
        spanId,
        name: evidence.id,
        attributes: attributes({
          ...common,
          'langfuse.observation.type': 'AGENT',
          'langfuse.observation.input': clean.input,
          'langfuse.observation.output': clean.output,
          'langfuse.observation.metadata.manifest': clean.metadata,
        }),
      },
    ];
    if (clean.retrieval)
      spans.push({
        ...base,
        spanId: contentDigest({ traceId, kind: 'retrieval' }).slice(0, 16),
        parentSpanId: spanId,
        name: '251案例混合检索前20',
        attributes: attributes({
          ...common,
          'langfuse.observation.type': 'RETRIEVER',
          'langfuse.observation.input': clean.input,
          'langfuse.observation.output': clean.retrieval,
        }),
      });
    if (clean.generation)
      spans.push({
        ...base,
        spanId: contentDigest({ traceId, kind: 'generation' }).slice(0, 16),
        parentSpanId: spanId,
        name: '正常teacher-twin流程实际回复',
        attributes: attributes({
          ...common,
          'langfuse.observation.type': clean.metadata.modelGenerationExecuted ? 'GENERATION' : 'SPAN',
          'langfuse.observation.input': clean.generation.input,
          'langfuse.observation.output': clean.generation.output,
          'langfuse.observation.model.name': clean.generation.model,
          'langfuse.observation.usage_details': clean.generation.usage,
          'langfuse.observation.metadata.error': clean.generation.error,
          'langfuse.observation.metadata.runtimeTrace': clean.trace,
        }),
      });
    if (!(await connection.observationIds(traceId)).has(spanId))
      await connection.sendOtel({
        resourceSpans: [
          {
            resource: { attributes: attributes({ 'service.name': 'scrm-camp251-252-replay' }) },
            scopeSpans: [{ scope: { name: 'camp-replay', version: '1' }, spans }],
          },
        ],
      });
    for (const [name, value] of Object.entries(evidence.scores))
      await client.api.scores.create(
        {
          id: contentDigest({ traceId, name }),
          traceId,
          observationId: spanId,
          name,
          value,
          dataType: 'NUMERIC',
          environment: 'local',
          comment: '工程与检索范围检查，不代表业务正确率。',
          metadata: { scorerVersion: 'camp251-replay-engineering-v1' },
        },
        options,
      );
    let records: Record<string, unknown>[] = [],
      scores: { name: string; value: unknown }[] = [];
    for (let i = 0; i < 20; i++) {
      records = await connection.readObservations(traceId);
      scores = (await client.api.scoresV3.getManyV3({ traceId, limit: 100 })).data;
      if (
        records.length >= spans.length &&
        Object.keys(evidence.scores).every(name => scores.some(s => s.name === name && s.value === evidence.scores[name]))
      )
        break;
      await new Promise(r => setTimeout(r, 750));
    }
    const observed = records.find(r => r.id === spanId);
    if (
      !observed ||
      contentDigest(decoded(observed.input)) !== contentDigest(clean.input) ||
      contentDigest(decoded(observed.output)) !== contentDigest(clean.output)
    )
      throw new Error('CAMP_LANGFUSE_IO_MISMATCH');
    if (!Object.entries(evidence.scores).every(([name, value]) => scores.some(s => s.name === name && s.value === value)))
      throw new Error('CAMP_LANGFUSE_SCORE_MISMATCH');
    if (clean.generation) {
      const generation = records.find(r => r.id === contentDigest({ traceId, kind: 'generation' }).slice(0, 16));
      const output =
        typeof clean.generation.output === 'string' ? String(generation?.output ?? '') : decoded(generation?.output);
      const usage = generation?.usageDetails as Record<string, number> | undefined;
      if (
        !generation ||
        contentDigest(decoded(generation.input)) !== contentDigest(clean.generation.input) ||
        contentDigest(output) !== contentDigest(clean.generation.output)
      )
        throw new Error('CAMP_LANGFUSE_GENERATION_IO_MISMATCH');
      if (Object.entries(clean.generation.usage ?? {}).some(([key, value]) => (usage?.[key] ?? 0) !== value))
        throw new Error('CAMP_LANGFUSE_GENERATION_USAGE_MISMATCH');
    }
    const receipt = {
      caseId: evidence.id,
      traceId,
      datasetId: dataset.id,
      observations: records.length,
      scoreCount: Object.keys(evidence.scores).length,
      inputOutputAndScoresMatch: true,
      generationInputOutputUsageMatch: true,
      verifiedAt: new Date().toISOString(),
    };
    privateJson(resolve(directory, 'langfuse', evidence.id + '.json'), receipt);
    return receipt;
  } finally {
    await exporter.shutdown();
  }
}

export async function syncCampEmbeddings(root: string, runId: string) {
  const connection = await localLangfuse();
  if (!connection) throw new Error('LANGFUSE_REQUIRED');
  const folder = resolve(root, 'embedding-events');
  if (!existsSync(folder)) return { events: 0, verified: 0 };
  let count = 0,
    cursor = 0,
    halted = false;
  const files = readdirSync(folder).filter(n => n.endsWith('.json'));
  try {
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (;;) {
          const name = files[cursor++];
          if (!name || halted) return;
          const event = JSON.parse(readFileSync(resolve(folder, name), 'utf8'));
          const eventDigest = contentDigest(event),
            receiptFile = resolve(root, 'embedding-langfuse', event.id + '.json');
          if (existsSync(receiptFile) && JSON.parse(readFileSync(receiptFile, 'utf8')).eventDigest === eventDigest) {
            count++;
            continue;
          }
          const traceId = contentDigest({ campEmbedding: event.id }).slice(0, 32),
            spanId = traceId.slice(0, 16);
          const output = event.output ?? { error: event.error },
            input = event.input;
          if (!(await connection.observationIds(traceId)).has(spanId))
            await connection.sendOtel({
              resourceSpans: [
                {
                  resource: { attributes: attributes({ 'service.name': 'scrm-camp251-252-replay' }) },
                  scopeSpans: [
                    {
                      scope: { name: 'camp-embedding-evidence' },
                      spans: [
                        {
                          traceId,
                          spanId,
                          name: '251案例/252检索 embedding',
                          kind: 1,
                          startTimeUnixNano: nano(event.startedAt),
                          endTimeUnixNano: nano(event.endedAt),
                          status: { code: event.error ? 2 : 1 },
                          attributes: attributes({
                            'langfuse.environment': 'local',
                            'langfuse.session.id': runId,
                            'langfuse.observation.type': 'EMBEDDING',
                            'langfuse.observation.input': input,
                            'langfuse.observation.output': output,
                            'langfuse.observation.model.name': event.input.model,
                            'langfuse.observation.usage_details': {
                              input: event.usage?.prompt_tokens ?? event.usage?.total_tokens,
                            },
                            'langfuse.observation.metadata.version': 'camp251-252-v1',
                            'langfuse.observation.metadata.fullResponseStoredPrivately': true,
                          }),
                        },
                      ],
                    },
                  ],
                },
              ],
            });
          let row: Record<string, unknown> | undefined;
          for (let i = 0; i < 8; i++) {
            row = (await connection.readObservations(traceId)).find(r => r.id === spanId);
            if (row) break;
            await new Promise(r => setTimeout(r, 500));
          }
          if (
            !row ||
            contentDigest(decoded(row.input)) !== contentDigest(input) ||
            contentDigest(decoded(row.output)) !== contentDigest(output)
          )
            throw new Error('CAMP_EMBEDDING_READBACK_MISMATCH');
          const usage = row.usageDetails as Record<string, number> | undefined;
          const expectedInput = event.usage?.prompt_tokens ?? event.usage?.total_tokens;
          if (expectedInput !== undefined && usage?.input !== expectedInput)
            throw new Error('CAMP_EMBEDDING_USAGE_MISMATCH');
          privateJson(receiptFile, {
            eventId: event.id,
            eventDigest,
            traceId,
            inputOutputUsageMatch: true,
            verifiedAt: new Date().toISOString(),
          });
          count++;
          if (count % 100 === 0) console.log(JSON.stringify({ embeddingEventsVerified: count }));
        }
      }),
    );
  } catch (e) {
    halted = true;
    throw e;
  }
  const receipt = {
    events: count,
    verified: count,
    version: 'camp251-252-v1',
    runId,
    verifiedAt: new Date().toISOString(),
  };
  privateJson(resolve(root, 'embedding-langfuse-verification.json'), receipt);
  return receipt;
}
