// 每次 Agent 运行创建一套只读商品工具，本轮共享请求号、限流窗口和故障状态。
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createTool } from '@mastra/core/tools';
import type { ToolsInput } from '@mastra/core/agent';
import { z } from 'zod';
import { createCatalogMcpClient } from './catalog-mcp.js';
import { catalogSchemas, getProductInputSchema, listSectionsInputSchema, searchInputSchema } from './catalog-contract.js';
import type { CatalogMcpClient } from './catalog-mcp.js';

// 与真实服务契约一致：占位 token 仅用于本地 mock（MOCK_TOKEN 默认 dev-token）；
// 真实接入时通过 CATALOG_MCP_TOKEN 注入。
const PLACEHOLDER_TOKEN = 'dev-token';

export interface CatalogToolsOptions {
  /** 默认读 CATALOG_MCP_URL；测试或网关可显式覆盖 */
  url?: string;
  /** 默认读 CATALOG_MCP_TOKEN，再回落到 mock 占位 token */
  token?: string;
  /** 由调用网关提供，模型不可写。缺失时按本轮生成。 */
  requestId?: string;
  previousIds?: number[];
  timeoutMs?: number;
  sessionRatePerSecond?: number;
  logger?: (message: string) => void;
  /** 每次客户端惰性初始化时取一次；默认占位 genId('sess') */
  sessionId?: () => string;
  /** 连续失败后的短路时长；到期放一次探针，避免瞬时故障锁死整轮。默认 10 秒 */
  giveUpCooldownMs?: number;
}

const genId = (prefix: string) => `${prefix}-${randomUUID()}`;

const toolResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), data: z.unknown() }),
  z.object({ status: z.literal('unavailable'), code: z.string(), message: z.string() }),
]);
type ToolResult = z.infer<typeof toolResultSchema>;

const DEGRADE_HEADLINE = '商品查询暂时不可用';

const CONSECUTIVE_FAILURE_GIVE_UP = 2;
const DEFAULT_GIVE_UP_COOLDOWN_MS = 10_000;
const GIVE_UP_MESSAGE = '商品查询连续失败，请勿再调用此工具，直接按没有货盘数据的情况回答学员。';
const GIVE_UP_ESCALATED_MESSAGE = '本轮商品查询已被禁用，请立即停止重试，如实告诉学员暂时查不了商品。';

// 仅共享同一服务、同一会话的速率窗口。客户端、失败计数及商品证据均属本轮，不能跨请求复用。
type SessionWindow = { queue: Promise<void>; completed: number[]; expire?: NodeJS.Timeout };
const windows = new Map<string, SessionWindow>();
function schedule(key: string, action: (completed: number[]) => Promise<ToolResult>) {
  const window: SessionWindow = windows.get(key) ?? { queue: Promise.resolve(), completed: [] };
  windows.set(key, window);
  clearTimeout(window.expire);
  const result = window.queue.then(() => action(window.completed));
  const release = () => {
    if (window.queue === tail) window.expire = setTimeout(() => windows.delete(key), 1000).unref();
  };
  const tail = result.then(release, release);
  window.queue = tail;
  return result;
}

export function createCatalogTools(options: CatalogToolsOptions = {}): ToolsInput {
  const url = (options.url ?? process.env.CATALOG_MCP_URL)?.trim();
  if (!url) return {};

  const token = options.token ?? process.env.CATALOG_MCP_TOKEN?.trim() ?? PLACEHOLDER_TOKEN;
  const rate = options.sessionRatePerSecond ?? 2;
  let client: CatalogMcpClient | undefined;
  let failures = 0;
  let announced = false;
  let giveUpUntil = 0;
  const cooldownMs = options.giveUpCooldownMs ?? DEFAULT_GIVE_UP_COOLDOWN_MS;
  // 连续失败只短路一段时间；到期后放一次探针，成功就完全恢复。瞬时故障不该锁死整轮。
  const fail = () => {
    failures++;
    if (failures >= CONSECUTIVE_FAILURE_GIVE_UP) giveUpUntil = Date.now() + cooldownMs;
  };
  const recover = () => { failures = 0; giveUpUntil = 0; announced = false; };
  let session: string | undefined;
  const sessionId = () => session ??= options.sessionId?.() ?? genId('sess');
  const getClient = () => client ??= createCatalogMcpClient({
    url,
    token,
    requestId: options.requestId ?? genId('req'),
    sessionId: sessionId(),
    timeoutMs: options.timeoutMs,
    logger: options.logger,
  });

  // 客户端本身已把一切错误归一成结构化结果，这里再兜一层 catch：
  // 任何异常（401/限流/超时/网络/未知结构）都变成给模型的降级信息，绝不炸掉对话。
  // 连续失败 ≥2 次后直接短路返回 GIVE_UP，明确命令模型停止重试。
  async function call(name: keyof typeof catalogSchemas, args: Record<string, unknown>, completed: number[], signal?: AbortSignal): Promise<ToolResult> {
    if (failures >= CONSECUTIVE_FAILURE_GIVE_UP && Date.now() < giveUpUntil) {
      const message = announced ? GIVE_UP_ESCALATED_MESSAGE : GIVE_UP_MESSAGE;
      announced = true;
      return { status: 'unavailable', code: 'CATALOG_GIVE_UP', message };
    }
    try {
      signal?.throwIfAborted();
      while (completed.length >= rate) {
        const wait = completed[0]! + 1000 - performance.now();
        if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
        completed.shift();
      }
      signal?.throwIfAborted();
      const { intent: _intent, clear: _clear, replacePrevious, requestedCount: _count, ...params } = args;
      const search = name === 'search_products' && options.previousIds !== undefined;
      const excluded = search && replacePrevious ? options.previousIds! : [];
      const result = await getClient().callTool(name, search ? { ...params, fullCatalog: true, excludeIds: excluded } : params, signal);
      completed.push(performance.now());
      if (result.ok) {
        // 白名单字段进入模型。即使 HTTP 成功，错配的详情、缺失标题或异常响应也不能授权发卡。
        const payload = catalogSchemas[name].output.safeParse(result.data);
        if (!payload.success || (name === 'get_product' && (!('id' in payload.data) || payload.data.id !== args.id))) {
          fail();
          return { status: 'unavailable', code: 'INVALID_RESPONSE', message: DEGRADE_HEADLINE };
        }
        recover();
        return { status: 'ok', data: payload.data };
      }
      // 真实契约的确定性业务错误：不算服务故障，也不计入失败连击。
      // 41004 product_not_found → 模型按「没有这个商品」理解；41001 product_offline → 如实说已下架。
      if (result.error.code === 'product_not_found') {
        recover();
        return { status: 'ok', data: null };
      }
      if (result.error.code === 'product_offline') {
        recover();
        return { status: 'ok', data: { offline: true, message: '商品已下架' } };
      }
      fail();
      return {
        status: 'unavailable',
        code: result.error.code,
        message: `${DEGRADE_HEADLINE}（${result.error.code}）。请如实告知学员暂时查不了商品，按提示词降级回答，不要编造商品或价格。`,
      };
    } catch {
      if (signal?.aborted) return { status: 'unavailable', code: 'CATALOG_CANCELLED', message: '查询已取消' };
      fail();
      return {
        status: 'unavailable',
        code: 'CATALOG_UNEXPECTED',
        message: `${DEGRADE_HEADLINE}。请如实告知学员暂时查不了商品，按提示词降级回答，不要编造商品或价格。`,
      };
    }
  }

  function execute(name: keyof typeof catalogSchemas, rawInput: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const parsed = catalogSchemas[name].input.safeParse(rawInput);
    if (!parsed.success) {
      return Promise.resolve({ status: 'unavailable', code: 'CATALOG_INVALID_INPUT', message: `${DEGRADE_HEADLINE}：工具参数不合规，请修正后重试一次。` });
    }
    return schedule(JSON.stringify([url, sessionId()]), completed => call(name, parsed.data, completed, signal));
  }

  return {
    search_products: createTool({
      id: 'search-products',
      description: options.previousIds !== undefined
        ? '全库先筛选排序，再按 offset 和 limit 分页，返回 total 和 hasMore。按需要选择指标，价格和佣金由系统引用公开值。查不到与查询故障分开说明。'
        : '站内宠物商品货盘检索，选品时优先使用；返回商品 id/标题/卖点/分区等公开字段。查询失败时如实说明，不得编造商品，也不得泄露返回结果里的价格与佣金字段。',
      inputSchema: searchInputSchema,
      outputSchema: toolResultSchema,
      execute: (rawInput, context) => execute('search_products', rawInput, context?.abortSignal),
    }),
    get_product: createTool({
      id: 'get-product',
      description: '按商品 id 查询站内单个商品的公开详情（原价、售价、封面、轮播和详情图地址等），选品需要确认某个商品时使用。查询失败时如实说明，不得编造商品。',
      inputSchema: getProductInputSchema,
      outputSchema: toolResultSchema,
      execute: (rawInput, context) => execute('get_product', rawInput, context?.abortSignal),
    }),
    list_sections: createTool({
      id: 'list-sections',
      description: '列出站内商品货盘的全部分区（数字 id、名称、描述、上架商品数），用于先看分区再按分区检索商品。',
      inputSchema: listSectionsInputSchema,
      outputSchema: toolResultSchema,
      execute: (rawInput, context) => execute('list_sections', rawInput, context?.abortSignal),
    }),
  };
}
