import { z } from 'zod';

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
/** Persist only the public minimum plus an opaque internal child reference for reauthorization. */
export const ragAnswerSchema = z.object({
  mode: z.literal('rag.v1'),
  outcome: z.enum(['partial', 'clarification']),
  sources: z.array(z.object({
    sourceId: id, referenceId: id, version: id,
    title: z.string().min(1).max(200).regex(/\S/),
    excerpt: z.string().min(1).max(1000).regex(/\S/),
    childId: id,
    link: z.object({ label:z.string().min(1).max(100),url:z.string().min(1).max(500),verification:z.enum(['unverified','verified']) }).strict().optional(),
  }).strict()).max(4),
  warnings: z.array(z.enum(['RAG_EVIDENCE_ONLY', 'RAG_NO_EVIDENCE', 'RAG_INSUFFICIENT_EVIDENCE', 'RAG_EVIDENCE_WITHDRAWN', 'RAG_PARENT_BUDGET', 'RAG_SCOPE_CHANGED'])).max(10),
  embeddingModel: z.enum(['qwen3.7-text-embedding','qwen3.7-text-embedding-flash']).optional(),
  scopeFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((r, ctx) => {
  if (new Set(r.sources.map(s => s.sourceId)).size !== r.sources.length)
    ctx.addIssue({ code: 'custom', path: ['sources'], message: 'duplicate source IDs' });
  if (r.outcome === 'clarification' && r.sources.length)
    ctx.addIssue({ code: 'custom', path: ['sources'], message: 'clarification cannot claim citations' });
});
export type RagAnswer = z.infer<typeof ragAnswerSchema>;
