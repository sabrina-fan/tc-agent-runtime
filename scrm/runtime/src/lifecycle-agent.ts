import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { configuredRoutes, credentialFor } from './config.js';
import type { Route } from './config.js';
import { statePatchSchema } from './lifecycle-contract.js';
import type { LifecycleEvent, MemoryProjection } from './lifecycle-contract.js';
import { createRouteModel } from './route-model.js';
import { contentDigest } from './trace.js';

export const studentStateInstructions = `你是内部学员状态Agent，只从本次学员新消息和已有状态提出增量更新，输出指定JSON，不能给学员发消息，不能执行业务动作。
类别profile画像、learning学情自述、open_item未决事项、emotion短期情绪、risk内部服务风险。profile的key只可用device、platform、availability、learning_experience、learning_goal、communication_preference、daily_task_preference。
每项evidenceQuote必须是当前学员question里的连续原文子串，不能改写、不能引用历史老师或AI答复。basis=learner_statement用于明确自述；确需推断用ai_observation。无新持久信息则updates=[]，不要为了记忆而记录收到/谢谢或复述AI建议。
value简短概括，不存房贷、还贷、债务、身份证、电话等敏感细节；只保留教学需要的时间安排、学习目标与偏好。权益、套餐、订单、实付、剩余量不能写进记忆充当业务事实。
旧信息被学员更正时用同category/key更新；不能提前知道后续消息。画像不设过期ttlHours=null；emotion默认24小时，不贴永久人格标签。当前说不焦虑就按明确自述更新，不沿用旧推断。
未决问题默认active/waiting_student/waiting_teacher。有“收到/谢谢”不能当解决；只有学员明确解决或取消证据才status=resolved/cancelled。已听完是学员自报，不等于完成作业或验收。不得将自己的建议、希望赚钱等写成实际结果。
risk只用于有明确依据的退款诉求、反复未解决等内部观察，外层不会给学员端整份风险画像。
字段全部提供：category、key（小写英文点号）、value、evidenceQuote、basis、status、ttlHours。只输出schema指定内容。`;
export const studentStateVersion = 'student-state-v0.1-provenance';
export const studentStateHash = contentDigest(studentStateInstructions);
export async function extractStudentState(
  event: LifecycleEvent,
  current: MemoryProjection,
  options?: { route: Route; credential: string },
) {
  const route = options?.route ?? configuredRoutes().find(r => r.id === 'bailian-qwen-max');
  if (!route) throw new Error('STATE_ROUTE_UNAVAILABLE');
  const signal = AbortSignal.timeout(60000);
  const { model, record } = createRouteModel(route, {
    apiKey: options?.credential ?? credentialFor(route),
    thinking: false,
    maxRequests: 1,
    signal,
  });
  const agent = new Agent({
    id: 'student-state',
    name: '学员状态Agent',
    instructions: studentStateInstructions,
    model,
    maxRetries: 0,
    maxProcessorRetries: 0,
  });
  new Mastra({ agents: { state: agent }, logger: false });
  const result = await agent
    .generate(
      JSON.stringify({
        eventId: event.eventId,
        occurredAt: event.occurredAt,
        question: event.question,
        currentMemory: current,
      }),
      {
        structuredOutput: { schema: statePatchSchema },
        maxSteps: 1,
        modelSettings: { temperature: 0, maxOutputTokens: 1800, maxRetries: 0 },
        abortSignal: signal,
      },
    )
    .catch(() => {
      throw new Error('STATE_AGENT_REQUEST_FAILED');
    });
  if (signal.aborted || result.finishReason === 'length') throw new Error('STATE_AGENT_INCOMPLETE');
  return {
    patch: statePatchSchema.parse(result.object),
    usage: result.totalUsage,
    model: record.reportedModel ?? route.model,
    promptVersion: studentStateVersion,
    promptSha256: studentStateHash,
  };
}
