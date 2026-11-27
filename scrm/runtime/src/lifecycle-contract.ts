import { z } from 'zod';
import { imagesSchema } from './image-input.js';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const time = z.iso.datetime({ offset: true });
export const lifecycleEventSchema = z
  .strictObject({
    runId: id,
    eventId: id,
    sequence: z.number().int().positive(),
    tenantId: id,
    studentId: id,
    campId: id,
    occurredAt: time,
    threadId: id.default('default'),
    kind: z.enum(['learner_message', 'sop', 'clear_recent', 'withdraw', 'task_update']),
    question: z.string().max(4000).default(''),
    images: imagesSchema,
    sop: z
      .strictObject({
        templateId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/),
        text: z.string().min(1).max(2000),
        resourceCard: z.string().max(100).optional(),
      })
      .optional(),
    withdrawEventIds: z.array(id).max(30).optional(),
    taskUpdate: z
      .strictObject({
        taskId: id,
        status: z.enum(['confirmed', 'resolved', 'cancelled']),
        evidence: z.string().min(1).max(500),
        confirmedFor: time.optional(),
      })
      .optional(),
  })
  .superRefine((e, c) => {
    if (e.kind === 'learner_message' && !e.question.trim()) c.addIssue({ code: 'custom', message: '学员消息不能为空' });
    if (e.kind === 'sop' && !e.sop) c.addIssue({ code: 'custom', message: 'SOP缺少模板' });
    if (e.kind === 'withdraw' && !e.withdrawEventIds?.length) c.addIssue({ code: 'custom', message: '缺撤回目标' });
    if (e.kind === 'task_update' && !e.taskUpdate) c.addIssue({ code: 'custom', message: '缺任务回执' });
    if (e.taskUpdate?.status === 'confirmed' && !e.taskUpdate.confirmedFor)
      c.addIssue({ code: 'custom', message: '预约确认必须有明确时间' });
  });
export type LifecycleEvent = z.infer<typeof lifecycleEventSchema>;
export const stateUpdateSchema = z.strictObject({
  category: z.enum(['profile', 'learning', 'open_item', 'emotion', 'risk']),
  key: z.string().regex(/^[a-z][a-z0-9_.-]{0,70}$/),
  value: z.string().min(1).max(350),
  evidenceQuote: z.string().min(1).max(250),
  basis: z.enum(['learner_statement', 'ai_observation']),
  status: z.enum(['active', 'waiting_student', 'waiting_teacher', 'resolved', 'cancelled']),
  ttlHours: z.number().int().min(1).max(168).nullable(),
});
export const statePatchSchema = z.strictObject({ updates: z.array(stateUpdateSchema).max(12) });
export type StatePatch = z.infer<typeof statePatchSchema>;
export type StateUpdate = z.infer<typeof stateUpdateSchema>;
export type Scope = Pick<LifecycleEvent, 'runId' | 'tenantId' | 'studentId' | 'campId'>;
export type MemoryRecord = StateUpdate & {
  id: string;
  revision: number;
  sourceEventId: string;
  observedAt: string;
  validFrom: string;
  validUntil: string | null;
  supersededAt: string | null;
  invalidated: boolean;
  visibility: 'shared' | 'internal';
};
export const projectionSchema = z.object({
  revision: z.number().int().nonnegative(),
  asOf: time,
  records: z.array(
    z.object({
      category: z.string(),
      key: z.string(),
      value: z.string(),
      status: z.string(),
      sourceEventId: z.string(),
      observedAt: time,
    }),
  ),
});
export type MemoryProjection = z.infer<typeof projectionSchema>;
export class LifecycleError extends Error {
  constructor(
    public code: string,
    public status = 409,
  ) {
    super(code);
  }
}
