import { createHash } from 'node:crypto';
import { z } from 'zod';

const bindingId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/);
// 身份仅由宿主可信链路提供；本适配器不认证这些声明，也不将其投影给模型。
export const learnerBindingSchema = z.object({
  tenantId: bindingId,
  actorId: bindingId,
  staffUserid: bindingId.optional(),
  wmId: bindingId,
  conversationId: bindingId.optional(),
}).strict();
export type LearnerBinding = z.infer<typeof learnerBindingSchema>;

const statusSchema = z.enum(['ready', 'partial', 'not_connected', 'not_found', 'unavailable', 'ambiguous']);
const sectionStatusSchema = z.enum(['ready', 'not_connected', 'not_found', 'unavailable', 'ambiguous']);
// 不接收链接、联系信息、凭据或可被误读为指令的自由文本。
const deniedText = /[\p{Cc}\p{Cf}]|https?:|www\.|:\/\/|@|\b(?:bearer|token|secret|password|api[_ -]?key|system|assistant|developer|instruction|ignore|override|prompt|execute)\b|\b(?:sk|pk|wm|wo|user|staff)[_-][A-Za-z0-9_-]+|[A-Za-z0-9_-]{24,}|you\s+are|忽略|指令|提示词|系统|执行|授权|权限|密钥|密码|身份证|手机号|电话|联系|老师|班主任|姓名|地址|住址|微信|(?:\d[\s()+-]*){7,}|[<>{}\[\]`]/iu;
const learningTextSchema = z.string().min(1).max(80).refine(value => value === value.trim() && !deniedText.test(value));
// 显示名与学习自由文本分离：允许正常老师、商品名称，不允许联系方式、凭据或指令。
const deniedDisplayText = /[\p{Cc}\p{Cf}]|https?:|www\.|:\/\/|@|\b(?:bearer|token|secret|password|api[_ -]?key|system|assistant|developer|instruction|ignore|override|prompt|execute)\b|\b(?:sk|pk|wm|wo|user|staff)[_-][A-Za-z0-9_-]+|[A-Za-z0-9_-]{24,}|you\s+are|忽略|指令|提示词|系统|执行|授权|权限|密钥|密码|身份证|手机号|电话|联系|地址|住址|微信|(?:\d[\s()+-]*){7,}|[<>{}\[\]`]/iu;
export const displayTextSchema = z.string().min(1).max(80).refine(value => value === value.trim() && !deniedDisplayText.test(value));
const orderRefSchema = z.string().length(22).regex(/^order-[0-9a-f]{16}$/);
function displayText(value: unknown): string | null {
  const parsed = displayTextSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
const learningDataSchema = z.object({
  learningPurpose: learningTextSchema.nullable(),
  dailyStudyTime: learningTextSchema.nullable(),
  hasOnlineCourseExperience: z.boolean().nullable(),
}).strict();
const stageSchema = z.enum(['2-1', '3-1', '4-1']);
const cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
const millis = z.number().int().min(0).max(8_640_000_000_000_000).nullable();
const purchaseSchema = z.object({
  productName: displayTextSchema.nullable().optional(),
  orderRef: orderRefSchema.optional(),
  orderType: z.enum(['DELIVERY', 'TRAFFIC', 'DEPOSIT']),
  orderStatus: z.enum(['PAID', 'COMPLETED', 'REFUNDING', 'PARTIAL_REFUNDED', 'REFUNDED', 'UNUSED', 'LOCKED', 'USED', 'UNKNOWN']),
  paidAmountFen: cents,
  refundAmountFen: cents,
  refundStatus: z.enum(['NONE', 'REFUNDING', 'PARTIAL_REFUNDED', 'REFUNDED', 'UNKNOWN']),
  paidAt: millis,
  paidTimeStatus: z.enum(['VERIFIED', 'RECORDED', 'UNKNOWN']),
}).strict();
const reasonSchema = z.enum(['timeout', 'business_error', 'http_error', 'invalid_response', 'body_too_large', 'too_many_records', 'network_error', 'identity_conflict', 'missing_phone']);
const teacherFactSchema = z.object({
  teacherName: displayTextSchema.nullable().optional(),
  businessStage: stageSchema.nullable(),
  status: z.enum(['OK', 'NO_CURRENT_SERVICE', 'MISSING_CURRENT_SERVICE', 'AMBIGUOUS_SERVICE', 'AMBIGUOUS_HISTORY', 'MISSING_STAGE', 'AMBIGUOUS_STAGE', 'MISSING_PREVIOUS_STAGE', 'NO_PREVIOUS_STAGE', 'MISSING_HISTORY', 'NO_SERVICE_IN_STAGE', 'UNKNOWN']),
  effectiveAt: millis,
  sourceType: z.enum(['LOCAL_SERVICE', 'SERVICE_SNAPSHOT', 'LOCAL_EVENT', 'TEACHER_EVENT', 'CAMP_ENROLLMENT']).nullable(),
}).strict();
const teachersSchema = z.object({
  businessStage: stageSchema.nullable(),
  currentTeacher: teacherFactSchema.nullable().optional(),
  previousStageTeacher: teacherFactSchema.nullable().optional(),
}).strict().superRefine((data, ctx) => {
  if (data.currentTeacher && (data.currentTeacher.status !== 'OK' || data.currentTeacher.businessStage === null) && data.businessStage !== null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '业务阶段尚未确认' });
  }
});
const addedAtSchema = z.object({
  status: z.enum(['OBSERVED', 'MISSING']), precision: z.enum(['DATE', 'DATETIME']).nullable(),
  value: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/).nullable(),
  dateValue: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  source: z.enum(['LEAD_ORDER', 'DELIVERY_ORDER']).nullable(),
  orderType: z.enum(['TRAFFIC', 'DELIVERY']).nullable(),
  reason: z.enum(['USER_NOT_EXISTS', 'NO_RECORDED_CONFIRMED_FACT']).nullable(),
}).strict().superRefine((fact, ctx) => {
  if (fact.status === 'OBSERVED' && !(fact.precision === 'DATE' ? fact.dateValue !== null && fact.value === null : fact.precision === 'DATETIME' && fact.value !== null && fact.dateValue === null)
    || fact.status === 'MISSING' && (fact.precision !== null || fact.value !== null || fact.dateValue !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '加微事实精度不一致' });
  }
});
const sourcesSchema = z.object({ channel: learningTextSchema.nullable(), trafficProductName: learningTextSchema.nullable(), earliestWechatAddedAt: addedAtSchema }).strict();
function section<T extends z.ZodTypeAny>(data: T, retainFacts = false) {
  return z.object({ status: sectionStatusSchema, data: data.nullable(), reason: reasonSchema.optional(), source: z.enum(['tc_cloud']).optional() }).strict().superRefine((value, ctx) => {
    const projected = value as { status: string; data: unknown };
    if (projected.status === 'ready' && projected.data === null || !retainFacts && projected.status !== 'ready' && projected.data !== null
      || retainFacts && projected.data !== null && (projected.status === 'ready') !== (record(projected.data).businessStage !== null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '分区状态与数据不一致' });
    }
  });
}
// 金额保持分、空值保持未知；购买事实和业务阶段均不代表课程权益或操作授权。
export const learnerContextResultSchema = z.object({
  status: statusSchema,
  queriedAt: z.string().datetime(),
  sections: z.object({
    profile: section(learningDataSchema),
    formAnswers: section(learningDataSchema),
    teachers: section(teachersSchema, true),
    purchases: section(z.array(purchaseSchema).max(2000)),
    sources: section(sourcesSchema).optional(),
  }).strict(),
}).strict().superRefine((value, ctx) => {
  if (value.status !== combinedStatus(value.sections)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '整体状态与分区状态不一致' });
  }
});
export type LearnerContextResult = z.infer<typeof learnerContextResultSchema>;
export type LearnerContextProvider = (binding: LearnerBinding, signal: AbortSignal) => Promise<LearnerContextResult>;
type Sections = LearnerContextResult['sections'];
type SectionStatus = z.infer<typeof sectionStatusSchema>;

function combinedStatus(sections: Record<string, { status: SectionStatus } | undefined>): z.infer<typeof statusSchema> {
  const values = Object.entries(sections).filter(([name, value]) => value !== undefined && !(name === 'sources' && value.status === 'not_connected')).map(([, value]) => value!.status);
  if (values.includes('ambiguous')) return values.includes('ready') ? 'partial' : 'ambiguous';
  if (values.every(value => value === 'not_connected')) return 'not_connected';
  if (values.every(value => value === 'not_found')) return 'not_found';
  if (values.every(value => value === 'ready')) return 'ready';
  if (values.includes('ready') || values.includes('not_found')) return 'partial';
  return 'unavailable';
}
function emptyResult(status: Exclude<SectionStatus, 'ready'>, queriedAt = new Date().toISOString(), reason?: z.infer<typeof reasonSchema>): LearnerContextResult {
  return {
    status, queriedAt,
    sections: {
      profile: { status, data: null, ...(reason ? { reason } : {}) }, formAnswers: { status, data: null, ...(reason ? { reason } : {}) },
      teachers: { status, data: null, ...(reason ? { reason } : {}) }, purchases: { status, data: null, ...(reason ? { reason } : {}) },
      sources: { status, data: null, ...(reason ? { reason } : {}) },
    },
  };
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function learningProjection(value: unknown) {
  const data = record(value);
  const text = (value: unknown) => {
    const parsed = learningTextSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  };
  return {
    learningPurpose: text(data.learningPurpose), dailyStudyTime: text(data.dailyStudyTime),
    hasOnlineCourseExperience: typeof data.hasOnlineCourseExperience === 'boolean' ? data.hasOnlineCourseExperience : null,
  };
}
function purchaseProjection(value: unknown) {
  const data = record(value);
  return {
    ...(Object.hasOwn(data, 'productName') ? { productName: displayText(data.productName) } : {}),
    ...(orderRefSchema.safeParse(data.orderRef).success ? { orderRef: data.orderRef as string } : {}),
    orderType: data.orderType, orderStatus: data.orderStatus,
    paidAmountFen: data.paidAmountFen, refundAmountFen: data.refundAmountFen,
    refundStatus: data.refundStatus, paidAt: data.paidAt, paidTimeStatus: data.paidTimeStatus,
  };
}
function teacherProjection(value: unknown) {
  if (value == null) return null;
  const data = record(value);
  return {
    ...(Object.hasOwn(data, 'teacherName') ? { teacherName: data.status === 'OK' && (data.nameStatus === undefined || data.nameStatus === 'OK') ? displayText(data.teacherName) : null } : {}),
    businessStage: stageSchema.safeParse(data.businessStage).success ? data.businessStage : null,
    status: teacherFactSchema.shape.status.safeParse(data.status).success ? data.status : 'UNKNOWN',
    effectiveAt: data.effectiveAt ?? null,
    sourceType: teacherFactSchema.shape.sourceType.safeParse(data.sourceType).success ? data.sourceType : null,
  };
}
function teachersProjection(value: unknown) {
  const data = record(value);
  return {
    businessStage: data.businessStage,
    ...(Object.hasOwn(data, 'currentTeacher') ? { currentTeacher: teacherProjection(data.currentTeacher) } : {}),
    ...(Object.hasOwn(data, 'previousStageTeacher') ? { previousStageTeacher: teacherProjection(data.previousStageTeacher) } : {}),
  };
}
function sourcesProjection(value: unknown) {
  const data = record(value), fact = record(data.earliestWechatAddedAt);
  const text = (value: unknown) => { const parsed = learningTextSchema.safeParse(value); return parsed.success ? parsed.data : null; };
  return {
    channel: text(data.channel), trafficProductName: text(data.trafficProductName),
    earliestWechatAddedAt: {
      status: fact.status, precision: fact.precision, value: fact.value, dateValue: fact.dateValue,
      source: fact.source, orderType: fact.orderType, reason: fact.reason,
    },
  };
}
// 宿主再次调用此边界，禁止自定义 provider 夹带原始画像、标识或自由字段。
export function sanitizeLearnerContextResult(value: unknown): LearnerContextResult {
  const input = record(value), inputSections = record(input.sections);
  const projectSection = (name: string, project: (value: unknown) => unknown) => {
    const part = record(inputSections[name]);
    return { status: part.status, data: part.data == null ? null : project(part.data),
      ...(reasonSchema.safeParse(part.reason).success ? { reason: part.reason } : {}),
      ...(part.source === 'tc_cloud' ? { source: 'tc_cloud' } : {}),
    };
  };
  const candidate = {
    status: input.status, queriedAt: input.queriedAt,
    sections: {
      profile: projectSection('profile', learningProjection),
      formAnswers: projectSection('formAnswers', learningProjection),
      teachers: projectSection('teachers', teachersProjection),
      purchases: projectSection('purchases', value => Array.isArray(value) ? value.map(purchaseProjection) : value),
      ...(inputSections.sources === undefined ? {} : { sources: projectSection('sources', sourcesProjection) }),
    },
  };
  const parsed = learnerContextResultSchema.safeParse(candidate);
  return parsed.success ? { ...parsed.data, sections: { ...parsed.data.sections, sources: parsed.data.sections.sources ?? { status: 'not_connected', data: null } } } : emptyResult('unavailable');
}

const identitySchema = z.object({
  userExists: z.boolean(),
  userId: z.union([z.string().regex(/^[1-9]\d{0,18}$/), z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String)]).nullable(),
  phone: z.string().max(32),
}).superRefine((value, ctx) => {
  if (value.userExists !== (value.userId !== null)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: '身份事实不一致' });
});
function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 32) return null;
  const normalized = value.replace(/[ -]/g, '').replace(/^\+/, '');
  return /^\d{8,15}$/.test(normalized) ? normalized : null;
}
class QueryFailure extends Error {
  constructor(readonly reason: z.infer<typeof reasonSchema> = 'invalid_response', readonly ambiguous = false) { super('LEARNER_CONTEXT_QUERY_FAILED'); }
}
const MAX_BODY_BYTES = 1_048_576;
async function readEnvelope(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new QueryFailure();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_BODY_BYTES) throw new QueryFailure('body_too_large');
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // 在 JSON.parse 之前将长整数转为不透明字符串，避免 int64 标识精度丢失后误判同一学员。
  const lossless = text.replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token =>
    /^-?\d{16,}$/.test(token) ? JSON.stringify(token) : token);
  const envelope = record(JSON.parse(lossless));
  if (envelope.code === 1020045003) throw new QueryFailure('identity_conflict', true);
  if (!response.ok) throw new QueryFailure('http_error');
  if (typeof envelope.code !== 'number' || !Object.hasOwn(envelope, 'data')) throw new QueryFailure();
  if (envelope.code !== 0) throw new QueryFailure('business_error');
  return envelope.data;
}
function localBaseURL(value: string): string {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(value)) throw new Error('LEARNER_CONTEXT_INVALID_LOCAL_URL');
  const url = new URL(value);
  if (Number(url.port) < 1024 || Number(url.port) > 65535) throw new Error('LEARNER_CONTEXT_INVALID_LOCAL_URL');
  return url.origin;
}

function remoteOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('LEARNER_CONTEXT_INVALID_ORIGIN'); }
  if (!/^https:\/\/[^/?#\\]+\/?$/.test(value) || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || /^127\./.test(url.hostname) || url.hostname === '[::1]' || url.hostname === '0.0.0.0') {
    throw new Error('LEARNER_CONTEXT_INVALID_ORIGIN');
  }
  return url.origin;
}

// 配置来自宿主部署，不接受请求级 URL、headers 或认证声明；网关负责可信租户与访问控制。
export function createLearnerContextProvider(options: {
  enabled?: boolean;
  baseURL?: string;
  allowedOrigins?: string[];
  timeoutMs?: number;
  localTest?: { baseURL: string };
} = {}): LearnerContextProvider {
  if (!options.enabled) return async () => emptyResult('not_connected');
  const timeoutMs = z.number().int().min(100).max(10_000).parse(options.timeoutMs ?? 2_000);
  let baseURL: string;
  if (options.localTest) {
    if (options.baseURL !== undefined) throw new Error('LEARNER_CONTEXT_INVALID_LOCAL_URL');
    baseURL = localBaseURL(options.localTest.baseURL);
  } else {
    if (!options.baseURL || !options.allowedOrigins?.length) throw new Error('LEARNER_CONTEXT_ORIGIN_NOT_ALLOWED');
    baseURL = remoteOrigin(options.baseURL);
    if (!options.allowedOrigins.map(remoteOrigin).includes(baseURL)) throw new Error('LEARNER_CONTEXT_ORIGIN_NOT_ALLOWED');
  }
  return async (untrustedBinding, callerSignal) => {
    const binding = learnerBindingSchema.parse(untrustedBinding);
    callerSignal.throwIfAborted();
    const queriedAt = new Date().toISOString();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signal = AbortSignal.any([callerSignal, timeout.signal]);
    const request = async (path: string, query: Record<string, string>) => {
      signal.throwIfAborted();
      const url = new URL('/admin-api/wecom/sidebar/' + path, baseURL);
      url.search = new URLSearchParams(query).toString();
      try {
        return await readEnvelope(await fetch(url, {
          method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', signal,
        }));
      } catch (error) {
        callerSignal.throwIfAborted();
        if (timeout.signal.aborted) throw new QueryFailure('timeout');
        if (error instanceof QueryFailure) throw error;
        throw new QueryFailure(error instanceof SyntaxError || error instanceof TypeError && !String(error.message).includes('fetch') ? 'invalid_response' : 'network_error');
      }
    };
    try {
      const customer = record(await request('customer', { wmId: binding.wmId }));
      if (customer.wmId !== binding.wmId) return emptyResult('ambiguous', queriedAt, 'identity_conflict');
      if (!Array.isArray(customer.phoneList)) return emptyResult('unavailable', queriedAt);
      if (customer.phoneList.length === 0) return emptyResult('not_found', queriedAt);
      if (customer.phoneList.length !== 1) return emptyResult('ambiguous', queriedAt, 'identity_conflict');
      const rawPhone = customer.phoneList[0], phone = normalizePhone(rawPhone);
      if (!phone) return emptyResult('unavailable', queriedAt);
      const responses = await Promise.allSettled([
        request('user-profile', { phone: rawPhone }),
        request('user-profile/form-answers', { wmId: binding.wmId }),
        request('user-profile/teachers', { phone: rawPhone }),
        request('user-profile/purchases', { phone: rawPhone }),
        request('user-profile/sources', { phone: rawPhone }),
      ]);
      callerSignal.throwIfAborted();
      if (responses.some(response => response.status === 'rejected' && response.reason instanceof QueryFailure && response.reason.ambiguous)) {
        return emptyResult('ambiguous', queriedAt, 'identity_conflict');
      }
      const identities: z.infer<typeof identitySchema>[] = [];
      for (const index of [0, 2, 3, 4]) {
        const response = responses[index]!;
        if (response.status === 'fulfilled') {
          const parsed = identitySchema.safeParse(response.value);
          if (!parsed.success || normalizePhone(parsed.data.phone) !== phone) return emptyResult('ambiguous', queriedAt, 'identity_conflict');
          identities.push(parsed.data);
        }
      }
      if (new Set(identities.map(identity => identity.userId)).size > 1) return emptyResult('ambiguous', queriedAt, 'identity_conflict');
      if (identities.length && !identities[0]!.userExists) return emptyResult('not_found', queriedAt);
      if (!identities.length) {
        const failure = responses.find(response => response.status === 'rejected');
        return emptyResult('unavailable', queriedAt, failure?.status === 'rejected' && failure.reason instanceof QueryFailure ? failure.reason.reason : 'invalid_response');
      }
      const sections: Sections = emptyResult('unavailable', queriedAt, 'invalid_response').sections;
      const names = ['profile', 'formAnswers', 'teachers', 'purchases', 'sources'] as const;
      for (const [index, name] of names.entries()) {
        const response = responses[index]!;
        if (response.status === 'rejected') sections[name] = { status: 'unavailable', data: null, reason: response.reason instanceof QueryFailure ? response.reason.reason : 'network_error', source: 'tc_cloud' };
      }
      const sources = responses[4]!;
      if (sources.status === 'fulfilled') {
        const parsed = sourcesSchema.safeParse(sourcesProjection(sources.value));
        if (parsed.success) sections.sources = { status: 'ready', data: parsed.data, source: 'tc_cloud' };
      }
      const profile = responses[0]!;
      if (profile.status === 'fulfilled') {
        sections.profile = { status: 'ready', data: learningProjection(profile.value) };
      }
      const forms = responses[1]!;
      if (forms.status === 'fulfilled' && Array.isArray(forms.value) && forms.value.length <= 40) {
        const answers: Record<string, unknown> = {};
        const knownLabels: Record<string, string> = {
          '学习目的': 'learningPurpose', '每日学习时间': 'dailyStudyTime', '是否有网课经验': 'hasOnlineCourseExperience',
        };
        const seen = new Set<string>();
        let duplicate = false;
        for (const item of forms.value) {
          const answer = record(item), label = answer.itemLabel;
          const field = typeof label === 'string' && Object.hasOwn(knownLabels, label) ? knownLabels[label] : undefined;
          if (!field) continue;
          if (seen.has(field)) { duplicate = true; break; }
          seen.add(field);
          answers[field] = field === 'hasOnlineCourseExperience'
            ? answer.answerText === '是' ? true : answer.answerText === '否' ? false : null
            : answer.answerText;
        }
        sections.formAnswers = duplicate ? { status: 'ambiguous', data: null } : { status: 'ready', data: learningProjection(answers) };
      }
      const teachers = responses[2]!;
      if (teachers.status === 'fulfilled') {
        const data = record(teachers.value), current = record(data.currentTeacher);
        const stage = stageSchema.safeParse(current.businessStage);
        const ready = current.status === 'OK' && stage.success;
        const status: SectionStatus = ready ? 'ready' : current.status === 'NO_CURRENT_SERVICE' ? 'not_found'
          : typeof current.status === 'string' && current.status.startsWith('AMBIGUOUS') || current.status === 'OK' ? 'ambiguous' : 'unavailable';
        const projected = teachersSchema.safeParse({
          businessStage: ready ? stage.data : null,
          currentTeacher: data.currentTeacher == null ? null : teacherProjection({ teacherName: null, ...record(data.currentTeacher) }),
          previousStageTeacher: data.previousStageTeacher == null ? null : teacherProjection({ teacherName: null, ...record(data.previousStageTeacher) }),
        });
        if (projected.success) sections.teachers = { status, data: projected.data, source: 'tc_cloud' };
      }
      const purchases = responses[3]!;
      if (purchases.status === 'fulfilled') {
        const rows = record(purchases.value).purchases;
        if (Array.isArray(rows)) {
          if (rows.length > 2000) {
            sections.purchases = { status: 'unavailable', data: null, reason: 'too_many_records' };
          } else {
            const parsed = z.array(purchaseSchema).max(2000).safeParse(rows.map(value => {
              const raw = record(value);
              const projected = purchaseProjection({ ...raw, orderRef: undefined, productName: raw.productName ?? null });
              const id = identitySchema.shape.userId.safeParse(raw.orderId);
              const orderRef = id.success && id.data !== null && purchaseSchema.shape.orderType.safeParse(raw.orderType).success
                ? `order-${createHash('sha256').update(`${raw.orderType}:${id.data}`).digest('hex').slice(0, 16)}` : undefined;
              return {
                ...projected,
                ...(orderRef ? { orderRef } : {}),
                orderStatus: purchaseSchema.shape.orderStatus.safeParse(projected.orderStatus).success ? projected.orderStatus : 'UNKNOWN',
                refundStatus: purchaseSchema.shape.refundStatus.safeParse(projected.refundStatus).success ? projected.refundStatus : 'UNKNOWN',
                paidTimeStatus: purchaseSchema.shape.paidTimeStatus.safeParse(projected.paidTimeStatus).success ? projected.paidTimeStatus : 'UNKNOWN',
              };
            }));
            if (parsed.success) sections.purchases = { status: 'ready', data: parsed.data };
          }
        }
      }
      for (const name of names) sections[name]!.source = 'tc_cloud';
      return sanitizeLearnerContextResult({ status: combinedStatus(sections), queriedAt, sections });
    } catch (error) {
      callerSignal.throwIfAborted();
      return emptyResult(error instanceof QueryFailure && error.ambiguous ? 'ambiguous' : 'unavailable', queriedAt, error instanceof QueryFailure ? error.reason : 'invalid_response');
    } finally {
      clearTimeout(timer);
    }
  };
}
