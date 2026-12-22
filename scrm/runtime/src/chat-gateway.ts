// 票 7：聊天服务壳——小它 AgentGateway 契约的「真实模型 provider」。
// 接收小它 BFF 转来的学员消息，流式（SSE）返回回答 + 商品 ID + 推荐问题。
// 职责边界（ADR 0001 / spec 6.1，不单方面扩展协议字段）：
// - requestId 幂等、重试冲突、停止信号归小它 BFF；本层同一 requestId 重复调用按新请求处理；
// - 中台不落自有会话存储、无状态；history 由 BFF 传全量（≤200 条），本层压缩为最近 5 轮 + 当前问题；
// - cards 只含 productId（从回答里的 [商品:<id>] 记号解析），卡片字段水合由 BFF 完成。

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { CATALOG_CONTEXT } from './catalog-contract.js';
import { z } from 'zod';
import type { FollowupGenerator } from './followup-suggestions.js';

export const CHAT_PATH = '/agent/chat';

export type GatewayEvent =
  | { type: 'meta'; requestId: string; sessionId: string }
  | { type: 'delta'; text: string }
  | { type: 'cards'; cards: { productId: string }[] }
  | { type: 'suggestions'; suggestions: string[] }
  | { type: 'done'; text: string }
  | { type: 'error'; code: string; message: string; retryable: boolean };

export interface ChatHistoryMessage {
  role: string;
  content: string;
}

export interface ChatRequest {
  requestId: string;
  sessionId: string;
  userId?: string;
  question: string;
  history: ChatHistoryMessage[];
}

export class ChatRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ChatRequestError';
  }
}

const chatRequestSchema = z.object({
  requestId: z.string().trim().min(1),
  sessionId: z.string().default(''),
  userId: z.string().optional(),
  question: z.string().trim().min(1),
  history: z.array(z.object({ role: z.string(), content: z.string() })).default([]),
});

/** 非法 body（缺 requestId/question、history 结构不对等）→ 结构化错误码；HTTP 层转 400，不走 SSE。 */
export function validateChatRequest(body: unknown): ChatRequest {
  const parsed = chatRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues;
  const issueFor = (key: string) => issues.find(issue => issue.path[0] === key);
  if (issueFor('requestId')) throw new ChatRequestError('MISSING_REQUEST_ID', 'requestId 缺失或为空');
  if (issueFor('question')) throw new ChatRequestError('MISSING_QUESTION', 'question 缺失或为空');
  if (issueFor('history')) throw new ChatRequestError('INVALID_HISTORY', 'history 必须是 { role, content } 消息数组');
  throw new ChatRequestError('INVALID_REQUEST',
    `请求字段不合规：${issues.map(issue => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ')}`);
}

// ---- 会话压缩：BFF 传全量（≤200 条），中台压成最近 5 轮 + 当前问题，不落自有存储 ----

/** 压缩后可直接交给 agent.generate 的消息形状（与 mastra CoreMessage 的 user/assistant 分支对齐）。 */
export type ChatModelMessage = { role: 'user'; content: string } | { role: 'assistant'; content: string };

export function compressHistory(
  history: readonly ChatHistoryMessage[],
  maxTurns = 5,
  maxMessages = 200,
): ChatModelMessage[] {
  // >200 条只取最近 200 条再压缩；只有 user/assistant 的最终回答进入上下文。
  const trimmed = history.slice(-maxMessages).filter((message): message is ChatHistoryMessage & { role: 'user' | 'assistant' } =>
    (message.role === 'user' || message.role === 'assistant')
    && typeof message.content === 'string' && message.content.trim().length > 0);
  if (maxTurns <= 0 || maxMessages <= 0) return [];
  let turns = 0;
  // 从最近一条用户消息向前数轮数。窗口从回答中间截断时，保留最后完整的一轮，跳过开头的悬空回答。
  let start = trimmed.length;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    if (trimmed[i]!.role !== 'user') continue;
    start = i;
    if (++turns >= maxTurns) break;
  }
  return trimmed.slice(start).map(({ role, content }) => ({ role, content }));
}

// ---- 商品 ID 记号解析：cards 只含 productId，价格佣金不进 cards ----

const PRODUCT_CARD_PATTERN = /\[商品:([^\]\s]+)\]/gu;
const MAX_CARDS = 2;

export function parseProductCards(text: string, max = MAX_CARDS): { productId: string }[] {
  const seen = new Set<string>();
  const cards: { productId: string }[] = [];
  for (const match of text.matchAll(PRODUCT_CARD_PATTERN)) {
    const productId = match[1]!;
    if (seen.has(productId)) continue;
    seen.add(productId);
    cards.push({ productId });
    if (cards.length >= max) break;
  }
  return cards;
}

// 拒答/兜底类回答不生成追问建议：0.4 输出闸门的兜底话术特征 + 显式拒答措辞。
export const REFUSAL_PATTERN = /我不推荐|我主要负责带货产品相关/u;

async function safeSuggestions(
  followup: FollowupGenerator | undefined,
  question: string,
  answer: string,
): Promise<string[]> {
  if (!followup) return [];
  try {
    const list = await followup(question, answer);
    if (!Array.isArray(list)) return [];
    return list.filter(item => typeof item === 'string' && item.trim().length > 0).slice(0, 2);
  } catch {
    return []; // 任何失败静默降级为空数组，前端不展示即可
  }
}

// generate 是一次性的，delta 按句切（长句再按固定长度补切）；事件序正确即可，不必真流式。
const DELTA_MAX_CHARS = 40;

export function splitDeltas(text: string, maxChars = DELTA_MAX_CHARS): string[] {
  const chunks: string[] = [];
  for (const piece of text.split(/(?<=[。！？!?；;\n])/u)) {
    if (!piece) continue;
    for (let offset = 0; offset < piece.length; offset += maxChars) {
      chunks.push(piece.slice(offset, offset + maxChars));
    }
  }
  return chunks;
}

export interface ChatGatewayOptions {
  /** 已装配好的真实 Agent（createConfiguredAgents / 手工装配，走 createConfiguredRouteModel 质检闭环） */
  agent: Agent;
  /** 继续追问推荐（followup-suggestions）；缺省时 suggestions 恒为空数组 */
  followup?: FollowupGenerator;
  /** 显式覆盖步数时生效，缺省沿用 Agent 的工具及收尾预算 */
  maxSteps?: number;
  /** 压缩保留的最多轮数，默认 5 */
  maxHistoryTurns?: number;
  /** 压缩前最多保留的 history 条数（BFF 上限），默认 200 */
  maxHistoryMessages?: number;
  /** 单条 delta 最大长度，默认 40 */
  deltaMaxChars?: number;
  /** 预留鉴权：配置后要求 Authorization: Bearer <token>（小它契约中的预留校验位） */
  token?: string;
}

export interface ChatGateway {
  /** 核心逻辑：产出事件序列（与 HTTP/SSE 传输解耦，测试无需起网络）。 */
  handleChat(body: unknown): Promise<GatewayEvent[]>;
  /** 可直接挂到 node:http 的请求处理函数。 */
  requestHandler(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

export function serializeEvent(event: GatewayEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const errorBody = (code: string, message: string, retryable = false) => ({ error: { code, message, retryable } });

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export function createChatGateway(options: ChatGatewayOptions): ChatGateway {
  const maxTurns = options.maxHistoryTurns ?? 5;
  const maxMessages = options.maxHistoryMessages ?? 200;
  const deltaMaxChars = options.deltaMaxChars ?? DELTA_MAX_CHARS;

  async function handleChat(body: unknown): Promise<GatewayEvent[]> {
    const request = validateChatRequest(body);
    const meta: GatewayEvent = { type: 'meta', requestId: request.requestId, sessionId: request.sessionId };
    let answer: string;
    try {
      // 压缩历史 → 组 messages → agent.generate（现有 createConfiguredRouteModel 质检兜底在此闭环内）。
      const messages = [
        ...compressHistory(request.history, maxTurns, maxMessages),
        { role: 'user' as const, content: request.question },
      ];
      const requestContext = new RequestContext();
      requestContext.set(CATALOG_CONTEXT, { requestId: request.requestId, sessionId: request.sessionId });
      const result = await options.agent.generate(messages, {
        requestContext, ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
      });
      answer = (result.text ?? '').trim();
    } catch (error) {
      return [meta, {
        type: 'error', code: 'GENERATION_FAILED',
        message: `模型生成失败：${String((error as Error)?.message ?? error)}`, retryable: true,
      }];
    }
    if (!answer) {
      return [meta, { type: 'error', code: 'EMPTY_ANSWER', message: '模型返回了空回答', retryable: false }];
    }
    const events: GatewayEvent[] = [meta,
      ...splitDeltas(answer, deltaMaxChars).map(text => ({ type: 'delta' as const, text }))];
    const cards = parseProductCards(answer);
    if (cards.length > 0) events.push({ type: 'cards', cards });
    if (REFUSAL_PATTERN.test(answer)) {
      // 错误/拒答类回答不生成 suggestions；仍是正常完成，不发 error。
      return [...events, { type: 'done', text: answer }];
    }
    events.push({ type: 'suggestions', suggestions: await safeSuggestions(options.followup, request.question, answer) });
    events.push({ type: 'done', text: answer });
    return events;
  }

  async function requestHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const path = (req.url ?? '').split('?')[0]!;
      if (req.method !== 'POST') {
        return writeJson(res, 405, errorBody('METHOD_NOT_ALLOWED', '仅支持 POST /agent/chat'));
      }
      if (path !== CHAT_PATH) {
        return writeJson(res, 404, errorBody('NOT_FOUND', '未知接口路径，仅支持 POST /agent/chat'));
      }
      if (options.token && req.headers.authorization !== `Bearer ${options.token}`) {
        return writeJson(res, 401, errorBody('AUTH_REQUIRED', 'Authorization 校验失败'));
      }
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return writeJson(res, 400, errorBody('INVALID_JSON', '请求体不是合法 JSON'));
      }
      const events = await handleChat(body);
      // 正常路径与 error 事件都走 SSE；400 类请求体问题不走 SSE（上面 handleChat 抛 ChatRequestError）。
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      for (const event of events) res.write(serializeEvent(event));
      res.end();
    } catch (error) {
      if (error instanceof ChatRequestError) {
        return writeJson(res, 400, errorBody(error.code, error.message));
      }
      if (!res.headersSent) {
        return writeJson(res, 500, errorBody('INTERNAL_ERROR', '服务内部错误'));
      }
      res.end();
    }
  }

  return { handleChat, requestHandler };
}
