import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { agentProfile } from './agent-profiles.js';
import { startCampCourseServer } from './camp-calendar.js';
import { openCampRetriever } from './camp-rag.js';
import { configuredRoutes, credentialFor } from './config.js';
import type { Route } from './config.js';
import { courseSkillInstructions, courseSkillsMetadata } from './course-skills.js';
import { extractStudentState, studentStateVersion, studentStateHash } from './lifecycle-agent.js';
import { LifecycleError } from './lifecycle-contract.js';
import type { LifecycleEvent } from './lifecycle-contract.js';
import { createLifecycleService, listenLifecycle } from './lifecycle-service.js';
import { scopeKey } from './lifecycle-store.js';
import { LifecycleWire } from './lifecycle-wire.js';
import { createQaRunner } from './qa.js';
import { createQaServer } from './server.js';
import { loadStudentMock, studentMockInstructions } from './student-mock.js';
import { contentDigest, TraceSession } from './trace.js';

export const lifecyclePromptVersion = 'teacher-twin-v0.10-lifecycle-memory';
const lifecycleInstructions = `
本轮是按同一学员串行推进的252隔离生命周期仿真，虚拟日期以服务上下文为准。你是AI学习助手，协助不凡老师答疑；有人询问身份时如实说明，不冒充真人、不编造老师正在路上或马上语音接通。
精简记忆来自本学员持久账本。当前学员明确更正优先于旧记忆；不要反复问已经知道的设备、时间偏好或卡点。近期历史是本轮AI已模拟投递的话，不是原老师答案。内部检索、ID、状态存储和脱敏占位符不输出给学员。
251历史参考只是未审案例，不是当前政策、本人权益或已完成事实。选择适合的平台、设备、卡点，禁止照搬其他人的菜单、权益、时间承诺。课程Skill按需要正常使用。
问营期今天/明天课表用getCampSchedule，缺通知是未知，不代表无课。模板自然周不等于已核正式教学周历。
本人权益先查getStudentEntitlements；具体课程/点评/预约能否使用再查getSimulatedServiceAccess。模拟分项开通结果优先于标准套餐目录，总次数不是剩余量；说明按当前模拟配置，不宣称真实订单。
真人沟通只可通过createCallbackRequest登记待办。工具回执pending不是已约好；没有动作回执不得声称已联系、已安排或已完成。渠道不支持直接实时语音通话，与能否提交预约是不同问题。已有待办先查getFollowupTasks，避免重复预约。
短句/表情/谢谢只需简短回应，可不追加学习任务。作业反馈用具体小步骤；愿意学习不是掌握，学员说听完只记自报，不等于作业已交。对收入不保证、不诱导辞职。
看截图使用实际图片；如果图片不可读要说明缺口。没有可用链接不输出“链接已隐藏”等标记，也不要声称刚发送了不存在的资料；SOP资源卡片由模拟投递器管理。
`;
export function lifecycleProfile() {
  const base = agentProfile('teacher-twin');
  const instructions =
    base.instructions + '\n' + courseSkillInstructions + '\n' + studentMockInstructions + '\n' + lifecycleInstructions;
  return {
    ...base,
    instructions,
    promptVersion: lifecyclePromptVersion,
    promptSha256: contentDigest(instructions),
    maxSteps: 6,
  };
}

const accessSchema = z
  .object({
    revision: z.string().min(1),
    mode: z.literal('manual-simulation').optional(),
    entitlements: z.array(
      z
        .object({
          id: z.string().min(1),
          allowed: z.boolean(),
          valid_from: z.string().datetime({ offset: true }),
          valid_until: z.string().datetime({ offset: true }).nullable(),
          boundary: z.literal('end_exclusive').optional(),
          mode: z.literal('simulation').optional(),
        })
        .strict()
        .refine(a => !a.valid_until || Date.parse(a.valid_until) > Date.parse(a.valid_from), 'INVALID_ACCESS_WINDOW'),
    ),
  })
  .strict()
  .refine(a => new Set(a.entitlements.map(e => e.id)).size === a.entitlements.length, 'DUPLICATE_FEATURE');
export async function createLifecycleRuntime(options: {
  root: string;
  token: string;
  modelRoute?: Route;
  modelCredential?: string;
  retriever?: {
    search: (q: string) => Promise<{ hits: { id: string; text: string; camp: string }[]; [key: string]: unknown }>;
    close: () => Promise<void>;
  };
}) {
  const root = options.root,
    fixture = resolve(root, 'mock/students.json');
  const students = JSON.parse(readFileSync(fixture, 'utf8')).students as {
    studentId: string;
    tenantId: string;
    campId: string;
  }[];
  const access = accessSchema.parse(JSON.parse(readFileSync(resolve(root, 'mock/access.json'), 'utf8')));
  const route = options.modelRoute ?? configuredRoutes().find(r => r.id === 'bailian-qwen-max');
  if (!route) throw new Error('LIFECYCLE_ROUTE_UNAVAILABLE');
  const credential = options.modelCredential ?? credentialFor(route);
  const retriever = options.retriever ?? (await openCampRetriever(resolve(root, 'knowledge')));
  const wire = new LifecycleWire(
    root,
    JSON.parse(readFileSync(resolve(root, 'run.json'), 'utf8')).runId,
    new URL(route.baseURL).origin,
  );
  const profile = lifecycleProfile();
  const metadata = {
    replyPromptVersion: profile.promptVersion,
    replyPromptSha256: profile.promptSha256,
    statePromptVersion: studentStateVersion,
    statePromptSha256: studentStateHash,
    skills: courseSkillsMetadata(),
    accessRevision: access.revision,
    model: route.model,
  };
  const service = createLifecycleService({
    root: resolve(root, 'state'),
    token: options.token,
    scopes: students,
    handlers: {
      async state(e, memory) {
        return wire.run(
          e.eventId,
          'state-agent',
          {
            ...metadata,
            lifecycleRunId: e.runId,
            scopeBinding: scopeKey(e),
            virtualTime: e.occurredAt,
            memoryRevision: memory.revision,
          },
          () => extractStudentState(e, memory, { route, credential }),
        );
      },
      async answer(e, context) {
        const trace = new TraceSession();
        return trace.run(() =>
          wire.run(
            e.eventId,
            'answer',
            {
              ...metadata,
              lifecycleRunId: e.runId,
              scopeBinding: scopeKey(e),
              virtualTime: e.occurredAt,
              memoryRevision: context.memory.revision,
            },
            async () => {
              const retrievalQuery = [
                e.question,
                ...context.memory.records
                  .filter(r => r.category === 'profile')
                  .slice(0, 3)
                  .map(r => r.value),
              ]
                .join('\n')
                .slice(0, 4000);
              const retrieval = await retriever.search(retrievalQuery);
              if (retrieval.hits.length !== 20 || retrieval.hits.some(h => h.camp !== '251'))
                throw new Error('LIFECYCLE_RAG_SPLIT_OR_COUNT');
              const course = await startCampCourseServer(root, e.occurredAt, undefined, {
                file: fixture,
                studentId: e.studentId,
              });
              const serviceAccess = (id: string) => {
                const grant = access.entitlements.find(a => a.id === id),
                  now = Date.parse(e.occurredAt);
                return {
                  simulated: true,
                  productionVerified: false,
                  revision: access.revision,
                  studentId: e.studentId,
                  asOf: e.occurredAt,
                  feature: id,
                  state: !grant
                    ? 'unknown'
                    : !grant.allowed
                      ? 'not_granted'
                      : now < Date.parse(grant.valid_from)
                        ? 'not_started'
                        : grant.valid_until && now >= Date.parse(grant.valid_until)
                          ? 'expired'
                          : 'active',
                  validUntil: grant?.valid_until ?? null,
                };
              };
              const scoped = createServer(async (req, res) => {
                const send = (s: number, d: unknown) => {
                  res.writeHead(s, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify(d));
                };
                const path = new URL(req.url ?? '/', 'http://127.0.0.1');
                if (req.headers.origin) return send(403, { code: 'BROWSER_ORIGIN_NOT_ALLOWED' });
                if (req.method === 'GET' && path.pathname === '/memory')
                  return send(200, {
                    studentId: e.studentId,
                    asOf: e.occurredAt,
                    memory: context.store.projection(e, e.occurredAt),
                  });
                if (req.method === 'GET' && path.pathname === '/tasks')
                  return send(200, { studentId: e.studentId, tasks: context.store.tasks(e) });
                if (req.method === 'GET' && path.pathname === '/access')
                  return send(200, serviceAccess(path.searchParams.get('feature') ?? ''));
                if (req.method === 'POST' && path.pathname === '/callback') {
                  let body = '';
                  for await (const part of req) {
                    body += part;
                    if (body.length > 4000) return send(413, { code: 'BODY_TOO_LARGE' });
                  }
                  try {
                    const { reason } = z.strictObject({ reason: z.string().min(1).max(300) }).parse(JSON.parse(body));
                    if (serviceAccess('manual-voice-appointment-request').state !== 'active')
                      return send(403, { code: 'CALLBACK_ACCESS_NOT_ACTIVE' });
                    if (!/语音|通话|电话|沟通|聊一聊|聊聊|有空|联系/.test(e.question))
                      return send(422, { code: 'CALLBACK_REQUEST_NOT_IN_LEARNER_INPUT' });
                    return send(200, context.store.createTask(e, 'voice_callback', reason));
                  } catch {
                    return send(400, { code: 'INVALID_CALLBACK_REQUEST' });
                  }
                }
                send(404, { code: 'SCOPED_CONTEXT_NOT_FOUND' });
              });
              const ctxUrl = await listenLifecycle(scoped);
              const query = async (path: string, data?: unknown) => {
                const response = await fetch(ctxUrl + path, {
                  method: data ? 'POST' : 'GET',
                  headers: data ? { 'Content-Type': 'application/json' } : undefined,
                  body: data ? JSON.stringify(data) : undefined,
                });
                const result = await response.json();
                return response.ok ? result : { ok: false, code: 'BOUND_TOOL_UNAVAILABLE', detail: result };
              };
              const tools = {
                ...course.tools,
                getLearnerMemory: createTool({
                  id: 'get-learner-memory',
                  description: '读取本学员当前时点的精简持久记忆；不含老师内部风险观察。',
                  inputSchema: z.strictObject({}),
                  outputSchema: z.unknown(),
                  execute: async () => query('/memory'),
                }),
                getFollowupTasks: createTool({
                  id: 'get-followup-tasks',
                  description: '读取本学员模拟预约与待办的实际回执状态，pending不等于已确认。',
                  inputSchema: z.strictObject({}),
                  outputSchema: z.unknown(),
                  execute: async () => query('/tasks'),
                }),
                getSimulatedServiceAccess: createTool({
                  id: 'get-simulated-service-access',
                  description: '核对当前学员本时点的分项模拟权限；不是生产权益。',
                  inputSchema: z.strictObject({
                    feature: z.enum([
                      'douyin-course',
                      'xiaohongshu-course',
                      'async-qa-and-homework-review',
                      'manual-voice-appointment-request',
                    ]),
                  }),
                  outputSchema: z.unknown(),
                  execute: async ({ feature }) => query('/access?feature=' + encodeURIComponent(feature)),
                }),
                createCallbackRequest: createTool({
                  id: 'create-callback-request',
                  description: '仅把本轮明确的真人沟通诉求登记到本地模拟预约；返回pending/复用回执，不拨号、不发企微。',
                  inputSchema: z.strictObject({ reason: z.string().min(1).max(300) }),
                  outputSchema: z.unknown(),
                  execute: async ({ reason }) => query('/callback', { reason }),
                }),
              };
              let qa: ReturnType<typeof createQaServer> | undefined;
              try {
                const visibleMemory = await query('/memory');
                const runner = createQaRunner({
                  profile,
                  additionalTools: tools,
                  courseApiUrl: course.url,
                  additionalReferenceText: JSON.stringify(
                    retrieval.hits.map(h => ({ id: h.id, text: h.text, camp: h.camp })),
                  ),
                  routes: [route],
                  resolveCredential: () => credential,
                  traceMetadata: { ...metadata, eventId: e.eventId },
                });
                qa = createQaServer(runner);
                const qaUrl = await listenLifecycle(qa);
                const request = {
                  agentId: 'teacher-twin',
                  routeId: route.id,
                  question: e.question,
                  images: e.images,
                  history: context.history,
                  referenceText: JSON.stringify({
                    virtualTime: e.occurredAt,
                    campId: '252',
                    assistantIdentity: 'AI学习助手，协助不凡老师',
                    memory: visibleMemory,
                    personalDataMode: 'local-student-mock',
                    personalAccessRevision: access.revision,
                    channelCapabilities: { directRealtimeVoiceCall: false, callbackRequest: true },
                    tasks: context.store.tasks(e),
                  }),
                  maxOutputTokens: 768,
                  timeoutMs: 60000,
                  temperature: 0.2,
                  thinking: false,
                };
                const response = await fetch(qaUrl + '/local/qa/v1/answer', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(request),
                });
                const result = (await response.json()) as Awaited<ReturnType<ReturnType<typeof createQaRunner>>> & {
                  code?: string;
                };
                if (!response.ok) throw new LifecycleError(result.code ?? 'QA_HTTP_FAILED', 503);
                if (
                  /\[(?:链接已隐藏|图片，文字索引未展开|手机号|编号)\]|c251-[a-f0-9]{12}|\/Users\//.test(result.answer)
                )
                  throw new LifecycleError('REPLY_INTERNAL_PLACEHOLDER', 503);
                const completionClaim = /已经.{0,8}(预约好|安排好|联系了|联系好)|已为.{0,8}(约好|安排好)/.test(
                  result.answer,
                );
                if (completionClaim && !context.store.tasks(e).some(t => t.status === 'confirmed'))
                  throw new LifecycleError('UNBACKED_COMPLETION_CLAIM', 503);
                return {
                  messages: result.replyMessages ?? [result.answer],
                  generation: result,
                  retrieval: { ...retrieval, hits: retrieval.hits },
                  historyUsed: context.history,
                  requestWithoutImageBytes: {
                    ...request,
                    images: request.images.map(i => ({ mediaType: i.mediaType, sha256: contentDigest(i.data) })),
                  },
                  trace: trace.snapshot(),
                  metadata,
                };
              } finally {
                if (qa) await new Promise<void>(r => qa!.close(() => r()));
                await new Promise<void>(r => scoped.close(() => r()));
                await course.close();
              }
            },
          ),
        );
      },
    },
  });
  return {
    ...service,
    metadata,
    async close() {
      await service.close();
      await retriever.close();
      wire.close();
    },
  };
}
