import { z } from 'zod';
import { displayTextSchema, type LearnerBinding } from './learner-context.js';
import { MultiRagError, multiRagHash } from './multi-rag-contract.js';
import { getPlanEntitlements, planIdSchema } from './plan-entitlement-catalog.js';

export type LookupTool = {
  description: string;
  parameters: Record<string, unknown>;
  parse: (args: unknown) => unknown;
  run: (args: unknown, signal: AbortSignal) => Promise<unknown>;
};
export function lookupTool<S extends z.ZodObject>(
  description: string,
  schema: S,
  execute: (input: z.output<S>, signal: AbortSignal) => Promise<unknown>,
): LookupTool {
  return {
    description,
    parameters: z.toJSONSchema(schema),
    parse: value => schema.parse(value),
    run: (input, signal) => execute(schema.parse(input), signal),
  };
}

const item = z
  .object({
    id: z.string().min(1).max(128),
    name: displayTextSchema,
    status: z.enum(['active', 'expired', 'pending', 'unknown']),
  })
  .strict();
const listResult = z
  .object({ items: z.array(item).max(30), hasMore: z.boolean() })
  .strict()
  .refine(value => new Set(value.items.map(row => row.id)).size === value.items.length);
const detailResult = item.extend({
  remaining: z.number().int().nonnegative().nullable(),
  unit: displayTextSchema.pipe(z.string().max(12)).nullable(),
  validUntil: z.iso.date().nullable(),
});
type BusinessLine = '2-1' | '3-1' | '4-1';
export type EntitlementScope = { binding: Readonly<LearnerBinding>; businessLine: BusinessLine };
/** Implementations must authorize both operations for the supplied learner and business line. */
export interface LearnerEntitlementProvider {
  list(scope: EntitlementScope, signal: AbortSignal): Promise<z.infer<typeof listResult>>;
  detail(scope: EntitlementScope, id: string, signal: AbortSignal): Promise<z.infer<typeof detailResult> | null>;
}
export const planToolDescription =
  '查询3-1标准套餐目录；省略plan列档位，指定plan读该档权益详情。标准条款不能证明本人已开通。';
export const planLookupSchema = z.object({ plan: planIdSchema.optional() }).strict();
export function readPlanTerms({ plan }: z.infer<typeof planLookupSchema>) {
  const result = getPlanEntitlements(plan ? [plan] : undefined);
  return {
    scope: result.scope,
    version: result.source.revision,
    data: plan ? result.data : result.data.plans.map(({ id, tierName }) => ({ id, tierName })),
  };
}

export function entitlementLookupTools(
  businessLine: BusinessLine,
  personal?: {
    provider: LearnerEntitlementProvider;
    scope: EntitlementScope;
    isCurrent: () => boolean;
  },
) {
  const tools: Record<string, LookupTool> = {};
  const facts: unknown[] = [];
  const guards: ((signal: AbortSignal) => Promise<boolean>)[] = [];
  const record = (name: string, data: unknown) => {
    facts.push({ tool: name, data });
    return data;
  };
  if (businessLine === '3-1') {
    tools.getPlanEntitlements = lookupTool(planToolDescription, planLookupSchema, async input =>
      record('getPlanEntitlements', readPlanTerms(input)),
    );
  }
  if (personal) {
    const { provider, scope, isCurrent } = personal;
    const listed = new Map<string, string>();
    const read = async <T>(fetch: (signal: AbortSignal) => Promise<T>, signal: AbortSignal) => {
      if (!isCurrent()) throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
      signal.throwIfAborted();
      const result = await fetch(signal);
      signal.throwIfAborted();
      if (!isCurrent()) throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
      const digest = multiRagHash([result]);
      guards.push(async fresh => isCurrent() && multiRagHash([await fetch(fresh)]) === digest && isCurrent());
      return result;
    };
    tools.listLearnerEntitlements = lookupTool(
      '查询本轮已授权学员的本人权益，返回临时ref供查详情。',
      z.object({}).strict(),
      async (_input, signal) => {
        const data = await read(async s => listResult.parse(await provider.list(scope, s)), signal);
        return record('listLearnerEntitlements', {
          scope: 'current-learner',
          hasMore: data.hasMore,
          items: data.items.map(({ id, name, status }, index) => {
            const ref = 'e' + (index + 1);
            listed.set(ref, id);
            return { ref, name, status };
          }),
        });
      },
    );
    tools.getLearnerEntitlementDetail = lookupTool(
      '用本轮列表返回的ref查询本人该项权益的剩余量及有效期。null表示未知。',
      z.object({ ref: z.string().regex(/^e[1-9][0-9]?$/) }).strict(),
      async ({ ref }, signal) => {
        const id = listed.get(ref);
        if (!id) return { status: 'unknown_ref' };
        const data = await read(async s => detailResult.nullable().parse(await provider.detail(scope, id, s)), signal);
        if (data && data.id !== id) throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
        if (!data) return record('getLearnerEntitlementDetail', { ref, status: 'not_found' });
        const { id: _internal, ...fields } = data;
        return record('getLearnerEntitlementDetail', { ref, ...fields });
      },
    );
  }
  return {
    tools,
    facts,
    revalidate: async (signal: AbortSignal) => (await Promise.all(guards.map(check => check(signal)))).every(Boolean),
  };
}
