// 商品 MCP 客户端（票 6：与小它真实服务契约对齐，feature/sunwentong@96f9488）。
// 只读商品 MCP 挂在 /mcp/assistant，Streamable HTTP 无状态模式。
// 真实契约要点（已核实小它源码与 @modelcontextprotocol/sdk 1.32.2 服务端源码）：
//   - 不强制 initialize 握手：无状态下每请求独立 McpServer，tools/call 直达工具处理器，
//     因此本客户端保留轻量 JSON-RPC 实现，不引入官方 SDK。
//   - Accept 必须同时含 application/json 与 text/event-stream，否则 406。
//   - 响应为 SSE 流（enableJsonResponse 未开启）：`event: message\ndata: {...}\n\n`。
//   - 工具失败：HTTP 200 + result.isError=true + 数字错误码（41004/41001/42901/...）。
//   - HTTP 层错误：401/406/400 返回 JSON-RPC {error:{code,message}}。
// requestId/sessionId 由调用方注入，绝不让模型生成；requestId 支持每调用刷新——
// 同一轮查询必须共用请求号，避免跨轮共享配额。

import { createHash } from 'node:crypto';

export interface CatalogMcpClientConfig {
  url: string;
  token: string;
  /** 由调用方注入（如网关生成的请求 id）；同一轮复用以便服务端计数 */
  requestId: string | (() => string);
  /** 由调用方注入的会话 id，可选 */
  sessionId?: string;
  /** 单次工具调用超时，默认 2000ms（契约：单次调用 2 秒超时） */
  timeoutMs?: number;
  /** 调用日志；默认 console.log，可注入静默或结构化 logger */
  logger?: (message: string) => void;
}

export interface CatalogMcpStructuredError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface CatalogMcpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export type CatalogMcpResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: CatalogMcpStructuredError };

export interface CatalogMcpClient {
  listTools(): Promise<CatalogMcpResult<CatalogMcpToolDefinition[]>>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CatalogMcpResult<unknown>>;
}

const DEFAULT_TIMEOUT_MS = 2000;

const ACCEPT_HEADER = 'application/json, text/event-stream';

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: unknown;
  result?: {
    tools?: unknown;
    structuredContent?: unknown;
    content?: { type?: string; text?: string }[];
    isError?: boolean;
  };
  error?: unknown;
}

function isStructuredError(value: unknown): value is CatalogMcpStructuredError {
  if (typeof value !== 'object' || value === null) return false;
  const raw = value as CatalogMcpStructuredError;
  // 真实服务的 JSON-RPC 错误体不带 retryable，视为不可重试
  return (typeof raw.code === 'string' || typeof raw.code === 'number')
    && typeof raw.message === 'string';
}

/** 错误码归一：优先用可读的 type（product_not_found 等），否则数字码转字符串（-32001 等）。 */
function normalizeError(raw: unknown, fallbackCode: string, fallbackMessage: string, fallbackRetryable: boolean): CatalogMcpStructuredError {
  if (!isStructuredError(raw)) {
    return { code: fallbackCode, message: fallbackMessage, retryable: fallbackRetryable };
  }
  const rawWithType = raw as CatalogMcpStructuredError & { type?: unknown };
  const code = typeof rawWithType.type === 'string' && rawWithType.type
    ? rawWithType.type
    : String(raw.code);
  return {
    code,
    message: raw.message,
    retryable: raw.retryable === true,
  };
}

function unwrapContent(response: JsonRpcResponse): unknown {
  if (response.result?.structuredContent !== undefined) return response.result.structuredContent;
  const text = response.result?.content?.[0]?.text;
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** 解析 SSE 响应体：真实服务对 tools/list、tools/call 都回 text/event-stream 单条 message 事件。 */
function parseSseResponse(raw: string): JsonRpcResponse | undefined {
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = block.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (!dataLines.length) continue;
    try {
      const message = JSON.parse(dataLines.join('\n')) as JsonRpcResponse;
      if (message && (message.result !== undefined || message.error !== undefined)) return message;
    } catch {
      // 忽略非 JSON 的 data 块，继续找下一段
    }
  }
  return undefined;
}

export function createCatalogMcpClient(config: CatalogMcpClientConfig): CatalogMcpClient {
  const url = config.url;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const log = config.logger ?? ((message: string) => console.log(message));
  let nextRpcId = 1;
  const resolveRequestId = (): string =>
    typeof config.requestId === 'function' ? config.requestId() : config.requestId;

  function post(method: 'tools/list' | 'tools/call', params: Record<string, unknown>, signal?: AbortSignal): Promise<CatalogMcpResult<unknown>> {
    const requestId = resolveRequestId();
    const startedAt = Date.now();
    const rpcId = nextRpcId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    return (async () => {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': ACCEPT_HEADER,
            'Authorization': `Bearer ${config.token}`,
            'X-Request-Id': requestId,
            ...(config.sessionId ? { 'X-Session-Id': config.sessionId } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
          signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
          redirect: 'error',
        });
        const contentType = String(response.headers.get('content-type') ?? '');
        let body: JsonRpcResponse | undefined;
        if (contentType.includes('text/event-stream')) {
          body = parseSseResponse(await response.text());
        } else {
          try {
            body = await response.json() as JsonRpcResponse;
          } catch {
            body = undefined;
          }
        }
        const durationMs = Date.now() - startedAt;
        if (!response.ok) {
          const error = normalizeError(body?.error, 'HTTP_ERROR', `HTTP ${response.status}`, response.status >= 500);
          log(`[catalog-mcp] requestId=${requestId} method=${method} ${error.code} 耗时=${durationMs}ms`);
          return { ok: false as const, error };
        }
        if (!body || body.jsonrpc !== '2.0' || body.id !== rpcId) {
          const error: CatalogMcpStructuredError = { code: 'INVALID_RESPONSE', message: `HTTP ${response.status}：无效或不匹配的 JSON-RPC 响应`, retryable: true };
          log(`[catalog-mcp] requestId=${requestId} method=${method} ${error.code} 耗时=${durationMs}ms`);
          return { ok: false as const, error };
        }
        if (body.error !== undefined) {
          const error = normalizeError(body.error, 'RPC_ERROR', 'JSON-RPC 错误', false);
          log(`[catalog-mcp] requestId=${requestId} method=${method} ${error.code} 耗时=${durationMs}ms`);
          return { ok: false as const, error };
        }
        // 工具失败：真实契约是 HTTP 200 + isError=true + 结构化错误（数字码）
        const payload = method === 'tools/list' ? body.result?.tools : unwrapContent(body);
        if (method === 'tools/list' && (!Array.isArray(payload) || !payload.every(tool =>
          typeof tool?.name === 'string' && tool.name.length && typeof tool.inputSchema === 'object' && tool.inputSchema))) {
          return { ok: false as const, error: { code: 'INVALID_RESPONSE', message: '商品工具列表格式错误', retryable: false } };
        }
        if (body.result?.isError === true || (payload !== null && typeof payload === 'object' && 'error' in (payload as Record<string, unknown>))) {
          const rawError = (payload as { error?: unknown } | null)?.error;
          const error = normalizeError(rawError, 'TOOL_ERROR', '工具调用失败', true);
          log(`[catalog-mcp] requestId=${requestId} method=${method} ${error.code} 耗时=${durationMs}ms`);
          return { ok: false as const, error };
        }
        // search_products 的 payload 是 { items: [...] } 对象，直接按数组长度计数会误报成 1。
        const items = payload !== null && typeof payload === 'object' && Array.isArray((payload as { items?: unknown }).items)
          ? (payload as { items: unknown[] }).items : payload;
        const resultCount = Array.isArray(items) ? items.length : (payload === null || payload === undefined ? 0 : 1);
        // 学员原文不落日志：搜索词只记哈希和长度，重复窄词可通过相同哈希识别。
        const query = (params?.arguments as { query?: unknown } | undefined)?.query;
        const queryHash = typeof query === 'string' && query.trim()
          ? createHash('sha256').update(query).digest('hex').slice(0, 8) : null;
        log(`[catalog-mcp] requestId=${requestId} method=${method} tool=${params.name ?? 'list'}`
          + ` queryHash=${JSON.stringify(queryHash)} queryLen=${typeof query === 'string' ? query.length : 0} 结果数=${resultCount} 耗时=${durationMs}ms`);
        return { ok: true as const, data: payload };
      } catch (error) {
        if (signal?.aborted) {
          return { ok: false as const, error: { code: 'CATALOG_CANCELLED', message: '查询已取消', retryable: false } };
        }
        const aborted = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');
        const error2: CatalogMcpStructuredError = aborted
          ? { code: 'TIMEOUT', message: `工具调用超过 ${timeoutMs}ms 超时`, retryable: true }
          : { code: 'NETWORK_ERROR', message: '无法连接商品服务', retryable: false };
        log(`[catalog-mcp] requestId=${requestId} method=${method} ${error2.code} 耗时=${Date.now() - startedAt}ms`);
        return { ok: false as const, error: error2 };
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  return {
    async listTools() {
      const result = await post('tools/list', {});
      return result.ok ? { ok: true as const, data: (result.data ?? []) as CatalogMcpToolDefinition[] } : result;
    },
    async callTool(name, args, signal) {
      return post('tools/call', { name, arguments: args ?? {} }, signal);
    },
  };
}
