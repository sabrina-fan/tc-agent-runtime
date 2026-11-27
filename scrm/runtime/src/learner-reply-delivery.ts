import { learnerCompletedSchema } from './learner-turn.js';

/** 回放只返回审核决定；即使调用方提供 sender，也不构成发送授权。 */
export async function dispatchLearnerReply(
  httpStatus: number, body: unknown,
  send: (draft: { runId: string; messages: { type: 'text'; text: string }[] }) => Promise<void>,
): Promise<'teacher_review' | 'failed'> {
  if (httpStatus !== 200) return 'failed';
  const parsed = learnerCompletedSchema.safeParse(body);
  if (!parsed.success) return 'failed';
  return 'teacher_review';
}
