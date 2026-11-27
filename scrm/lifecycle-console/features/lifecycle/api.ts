export type Json = Record<string, unknown>;
export type Review = { verdict: 'unreviewed' | 'pass' | 'needs_fix'; note: string; updatedAt?: string };
export type ImageRef = { url: string; alt: string };
export type SopSource = {
  sourceId: string;
  title: string;
  text: string;
  occurredAt: string;
  sha256: string;
  resources: { title: string; status: 'missing'; description: string }[];
};
export type EventRow = {
  eventId: string;
  sequence: number;
  kind: string;
  occurredAt: string;
  question: string;
  messages: string[];
  images: ImageRef[];
  status: string;
  deliveries: { status: string; resourceCard?: Json }[];
  qualityWarnings: string[];
  review: Review;
  memoryChanges: number;
  toolCount: number;
  sopSource?: SopSource | null;
};
export type MemoryRecord = {
  id: string;
  category: string;
  key: string;
  value: string;
  sourceEventId: string;
  observedAt: string;
  status: string;
  basis: string;
};
export type Memory = { revision: number; records: MemoryRecord[] };
export type Operation = {
  id: string;
  eventId: string;
  sequence: number;
  state: string;
  startedAt: string;
  endedAt?: string;
  sync: string;
  error?: string;
};
export type NextEvent = {
  eventId: string;
  kind: string;
  sequence: number;
  occurredAt: string;
  question: string;
  text?: string;
  imageCount: number;
  images: ImageRef[];
  sopSource?: SopSource | null;
};
export type RunItem = {
  id: string;
  name: string;
  mode: 'recorded' | 'probe' | 'interactive' | 'single_turn';
  createdAt: string;
  templateVersion?: string;
  eventCount: number;
  learnerTurns: number;
};
export type Run = RunItem & {
  learner: string;
  model: string;
  promptVersion: string;
  statePromptVersion: string;
  events: EventRow[];
  operations: Operation[];
  next: NextEvent | null;
  executedLearnerTurns: number;
  pilotLearnerTurns: number;
  plannedLearnerTurns: number;
  templateEvents: number;
  executionBusy: boolean;
  source: string;
};
export type Detail = EventRow & {
  memoryBefore: Memory;
  memoryAfter: Memory;
  injectedMemory: Memory | null;
  proposedUpdates: Json[];
  rejectedUpdates: Json[];
  toolCalls: { toolName: string; args: unknown; toolCallId: string }[];
  toolResults: { toolName: string; toolCallId: string; result: unknown }[];
  tasks: Json[];
  metadata?: Json;
  usage?: Json;
  elapsedMs?: number;
  stepCount?: number;
  startedAt: string;
  endedAt: string;
  retrieval: { id: string; text: string }[];
  audit: { value: Review; occurredAt: string }[];
  operation?: Operation;
};
export type Bootstrap = { csrf: string; runs: RunItem[]; defaultRunId: string };
const errors: Record<string, string> = {
  VIEWER_UNAVAILABLE: '评测服务暂时不可用，当前内容与草稿已保留。',
  STEP_ALREADY_RUNNING: '已有一步正在执行，请等待结果。',
  STEP_SEQUENCE_CHANGED: '进度已变化，请刷新后继续。',
  WORKER_UNAVAILABLE_OR_TIMEOUT: '接口连接失败或超时，可恢复当前一步。',
  STEP_REQUIRES_EXPLICIT_RETRY: '上次执行未完成，请选择恢复本步。',
  CONSOLE_ACTION_TOKEN_REQUIRED: '服务已重启，请刷新后重试；草稿会保留。',
};
export async function request<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  csrf?: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Lifecycle-Console': csrf ?? '' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(errors[data.code] ?? `请求未完成（${data.code ?? response.status}），请重试。`);
  return data as T;
}
export const time = (value: string) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(value));
export const kind = (k: string) =>
  ({
    learner_message: '学员消息',
    sop: '标准 SOP',
    task_update: '任务回执',
    clear_recent: '清空近期上下文',
    withdraw: '消息撤回',
  })[k] ?? k;
export const verdict = (v: string) => ({ unreviewed: '待复核', pass: '通过', needs_fix: '需修改' })[v] ?? v;
export const readable = (q: string) => q.replace(/\[图片[，,]\s*文字索引未展开\]/g, '').trim();
export const eventTitle = (e: EventRow | NextEvent) =>
  readable(e.question) || (e.kind === 'sop' ? '标准 SOP' : e.images.length ? '学员截图' : kind(e.kind));
export const category = (s: string) =>
  ({ profile: '画像', learning: '学情', open_item: '待处理', emotion: '短期情绪', risk: '内部风险' })[s] ?? s;
export const tool = (s: string) =>
  ({
    getCourseTimePolicy: '直播时间口径',
    getStudentProfile: '学员资料',
    getStudentEntitlements: '个人权益',
    getSimulatedServiceAccess: '分项权限',
    getCampSchedule: '本营课表',
    getFollowupTasks: '任务回执',
    createCallbackRequest: '登记预约',
    getLearnerMemory: '持久记忆',
    getCourseSchedule: '课程模板',
    getPlanEntitlements: '标准套餐',
    skill: '课程 Skill',
    skill_read: '课程资料',
    skill_search: '检索课程资料',
  })[s] ?? s;
