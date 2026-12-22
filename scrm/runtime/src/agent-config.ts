import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from '@mastra/core/agent';
import type { ToolsInput } from '@mastra/core/agent';
import { z } from 'zod';
import { baseURL, credentialFor, type Route } from './config.js';
import { loadPrompt } from './prompt.js';
import { createRouteModel } from './route-model.js';
import { createStudioMemory } from './studio-memory.js';
import { createCommerceSearchTools } from './commerce-search.js';
import { createCatalogTools } from './catalog-tools.js';
import { CATALOG_CONTEXT, catalogContext } from './catalog-contract.js';
import type { RequestContext } from '@mastra/core/request-context';
import { hasForeignPrice } from './catalog-price.js';
import { selectionInstructions } from './catalog-response.js';
import { catalogSteps } from './catalog-turn.js';
export { hasForeignPrice, learnerPriceNumbers } from './catalog-price.js';

// L2 配置驱动：Agent 的声明放 agents.json，代码只做校验与装配。
// 新增一个 Agent = 加一条配置 + 一个提示词文件，不碰 TypeScript；
// 内置的 teacher-twin / teacher-assistant 仍由 agent-profiles 构造，不在此配置里。

export const DEFAULT_AGENT_MODEL = 'scrm/company-bailian/qwen3.8-max';
const AGENT_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
// scrm/ 交给已注册网关；ark/ 由本模块直连方舟，不复用网关路由表。
const COMMERCE_FLASH = 'bailian/deepseek-v4.1-flash';
const MODEL_PATTERN = /^(?:scrm|ark)\/\S+$/u;
const ARK_PROVIDER = 'ark';
const ARK_DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3';
// 只放行方舟域名，避免 ARK_BASE_URL 被改成任意地址后把密钥发出去。
const ARK_HOST_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.volces\.com$/u;

export class AgentConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'AgentConfigError';
  }
}

const modelSchema = z.union([z.literal(COMMERCE_FLASH), z.string().regex(MODEL_PATTERN)]);
const agentSchema = z.object({
  id: z.string().min(3).max(48).regex(AGENT_ID_PATTERN, 'id 只允许小写字母、数字和连字符，且以字母开头'),
  name: z.string().min(1).max(60),
  description: z.string().max(400).default(''),
  audience: z.enum(['learner', 'teacher', 'customer']).default('customer'),
  promptFile: z.string().min(1),
  model: modelSchema.default(DEFAULT_AGENT_MODEL),
  thinking: z.boolean().default(true),
  webSearch: z.boolean().default(false),
  maxSteps: z.number().int().min(1).max(20).default(3),
  temperature: z.number().min(0).max(2).default(0),
  maxOutputTokens: z.number().int().min(256).max(8000).optional(),
  tools: z.array(z.string()).default([]),
}).transform(agent => agent.id === 'commerce-seller' && process.env.COMMERCE_MODEL !== undefined
  ? { ...agent, model: process.env.COMMERCE_MODEL } : agent)
.refine(agent => modelSchema.safeParse(agent.model).success, { path: ['model'], message: '模型路由无效' })
.refine(agent => !agent.webSearch || agent.model.startsWith('ark/'), {
  path: ['webSearch'], message: 'webSearch 仅支持 ark/ 模型',
});

const fileSchema = z.object({ agents: z.array(agentSchema).default([]) });

export type ConfiguredAgentSpec = z.infer<typeof agentSchema> & { instructions: string };

// 工具是函数，配置只能引用已注册的 preset；佣金和下单工具尚未接入。
// catalog-products 在 CATALOG_MCP_URL 未配置时返回空表，Agent 行为与未接入时完全一致。
type ToolPreset = (context?: RequestContext) => ToolsInput;
const toolPresets: Record<string, ToolPreset> = {
  'commerce-web-search': () => createCommerceSearchTools(),
  'catalog-products': context => {
    const ids = catalogContext.safeParse(context?.get(CATALOG_CONTEXT)).data;
    const sessionId = ids?.sessionId;
    return createCatalogTools({
      requestId: ids?.requestId,
      sessionRatePerSecond: ids?.sessionRatePerSecond,
      // HTTP 往返与 MCP 服务端执行分开计时。
      timeoutMs: ids?.toolTimeoutMs && ids.toolTimeoutMs + 1000,
      previousIds: ids?.version === 2 ? ids.previous?.map(item => item.id) ?? [] : undefined,
      ...(sessionId ? { sessionId: () => sessionId } : {}),
    });
  },
};

function configPath(configPath?: string): string {
  if (configPath) return resolve(configPath);
  if (process.env.SCRM_AGENTS_CONFIG) return resolve(process.env.SCRM_AGENTS_CONFIG);
  const root = process.env.SCRM_RUNTIME_ROOT;
  return root ? resolve(root, 'agents.json') : fileURLToPath(new URL('../agents.json', import.meta.url));
}

export function loadAgentConfig(configPathInput?: string): ConfiguredAgentSpec[] {
  const path = configPath(configPathInput);
  // 老发布包没有这个文件，缺文件按“没有配置型 Agent”处理，不能让其它 Agent 起不来。
  if (!existsSync(path)) return [];

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new AgentConfigError('AGENT_CONFIG_UNREADABLE', `${path} 读取或解析失败：${(error as Error).message}`);
  }

  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ');
    throw new AgentConfigError('AGENT_CONFIG_INVALID', `${path} 校验失败：${detail}`);
  }

  return parsed.data.agents.map(agent => {
    try {
      return { ...agent, instructions: selectRuntimeAdaptVariant(loadPrompt(agent.promptFile)) };
    } catch (error) {
      throw new AgentConfigError(
        'AGENT_PROMPT_MISSING',
        `Agent ${agent.id} 的提示词 ${agent.promptFile} 读取失败：${(error as Error).message}`,
      );
    }
  });
}

// ---- 商品货盘 MCP（CATALOG_MCP_URL）接入开关与提示词两态适配段 ----

/** 商品货盘 MCP 是否已配置；提示词两态与出口价格/记号质检都以此为开关。 */
export function hasCatalogMcp(): boolean {
  return Boolean(process.env.CATALOG_MCP_URL?.trim());
}

// v0.5 起提示词末尾用标记包住两个「Runtime 适配规则」变体：已接入货盘 / 未接入货盘。
// 不带标记的旧提示词（如 v0.4）原样返回，加载行为完全不变。
const ADAPT_VARIANTS_START = '<!-- runtime-adapt-variants -->';
const ADAPT_VARIANT_SPLIT = '<!-- runtime-adapt-variant -->';
const ADAPT_VARIANTS_END = '<!-- runtime-adapt-variants-end -->';

function selectRuntimeAdaptVariant(prompt: string): string {
  const start = prompt.indexOf(ADAPT_VARIANTS_START);
  const split = prompt.indexOf(ADAPT_VARIANT_SPLIT);
  const end = prompt.indexOf(ADAPT_VARIANTS_END);
  if (start === -1 || split === -1 || end === -1 || !(start < split && split < end)) return prompt;
  const base = prompt.slice(0, start);
  const variant = hasCatalogMcp()
    ? prompt.slice(start + ADAPT_VARIANTS_START.length, split)
    : prompt.slice(split + ADAPT_VARIANT_SPLIT.length, end);
  return `${base}${variant.trim()}`;
}

export function configuredAgentIds(specs: readonly ConfiguredAgentSpec[]): string[] {
  return specs.map(spec => spec.id);
}

// ARK_BASE_URL 来自环境变量，必须自行校验：只要域名变了，密钥就跟着去别处了。
function arkBaseURL(): string {
  const value = process.env.ARK_BASE_URL ?? ARK_DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AgentConfigError('ARK_ENDPOINT_NOT_ALLOWED', `ARK_BASE_URL 不是合法地址：${value}`);
  }
  const allowed =
    url.protocol === 'https:' &&
    ARK_HOST_PATTERN.test(url.hostname) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash;
  if (!allowed) throw new AgentConfigError('ARK_ENDPOINT_NOT_ALLOWED', `ARK_BASE_URL 不被允许：${value}`);
  return value.replace(/\/$/u, '');
}

function arkApiKey(): string {
  const key = process.env.ARK_API_KEY?.trim();
  if (!key) throw new AgentConfigError('ARK_CREDENTIAL_MISSING', 'ark/ 模型需要 ARK_API_KEY，当前未配置');
  return key;
}

/** scrm/ 原样交给已注册网关；ark/ 直连方舟，缺陷与用量仍走 route-model 的 trace。 */
/** 带货助手与追问建议器共用的百炼 deepseek 路由。读图已开启，图片通道由调用方接入。 */
export function commerceBailianRoute(): Route {
  return {
    id: 'commerce-bailian-deepseek-flash', source: 'bailian', account: 'company',
    model: COMMERCE_FLASH.split('/').slice(1).join('/'),
    baseURL: baseURL(process.env.COMMERCE_BAILIAN_BASE_URL ?? '', 'bailian'),
    credential: 'COMMERCE_BAILIAN_API_KEY', thinkingFormat: 'bailian', imageInput: true,
  };
}

export function resolveConfiguredModel(model: string, options: { webSearch?: boolean; catalogGate?: boolean; thinking?: boolean } = {}) {
  const [provider, ...rest] = model.split('/');
  const modelId = rest.join('/');
  if (model === COMMERCE_FLASH) {
    const route = commerceBailianRoute();
    // thinking === false 的轻量 Agent（追问建议器）不思考，也不下发 reasoning_effort。
    const { thinking, ...rest2 } = options;
    if (thinking === false) return createConfiguredRouteModel(route, credentialFor(route), rest2);
    const reasoningEffort = z.enum(['low', 'medium']).parse(process.env.COMMERCE_REASONING_EFFORT);
    return createConfiguredRouteModel(route, credentialFor(route), { ...rest2, reasoningEffort });
  }
  if (provider !== ARK_PROVIDER) return model;
  const route: Route = {
    id: `ark-${modelId}`,
    source: ARK_PROVIDER,
    account: 'company',
    model: modelId,
    baseURL: arkBaseURL(),
    credential: 'ARK_API_KEY',
    thinkingFormat: 'deepseek',
    imageInput: false,
  };
  return createConfiguredRouteModel(route, arkApiKey(), options);
}

const arkCitationSchema = z.object({
  type: z.literal('url_citation'),
  url_citation: z.object({
    title: z.string().trim().min(1).max(2000).optional(),
    url: z.string().max(8192).url().refine(value => {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    }),
  }),
});

/** Only provider annotations are sources; never infer citations from generated prose. */
function readArkSearch(raw: unknown) {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const data = object(raw);
  const count = object(object(data.usage).tool_usage).web_search;
  const sources: { type: 'source'; sourceType: 'url'; id: string; url: string; title?: string }[] = [];
  const seen = new Set<string>();
  const choice = Array.isArray(data.choices) ? object(data.choices[0]) : {};
  for (const message of [object(choice.message), object(choice.delta)]) {
    for (const annotation of Array.isArray(message.annotations) ? message.annotations : []) {
      const parsed = arkCitationSchema.safeParse(annotation);
      if (!parsed.success) continue;
      const { url, title } = parsed.data.url_citation;
      if (seen.has(url)) continue;
      seen.add(url);
      sources.push({ type: 'source', sourceType: 'url', id: url, url, ...(title ? { title } : {}) });
    }
  }
  return { sources, count: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined };
}

/** Agent instances survive multiple turns; each SDK call needs its own transport counters. */

// 检索结果原文进入模型上下文后，模型偶发把原始字段原样复读给学员。
// 该失败模式是概率性的（实测百题泄漏率 10%，重跑一次 9/10 修复），
// 因此在模型出口做确定性检测：泄漏即重生成一次，仍泄漏则给兜底话术。
const RAW_SEARCH_LEAK_PATTERN = /site_name:|auth_info_des|publish_time:|^index: \d/m;
const RAW_SEARCH_LEAK_FALLBACK =
  '我主要负责带货产品相关的，你说的这个问题这边可能不太擅长。你有什么猫和狗带货相关的问题吗？';

type GenerateResult = Awaited<ReturnType<ReturnType<typeof createRouteModel>['model']['doGenerate']>>;

function generateText(result: GenerateResult): string {
  return result.content
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join('');
}

/** 从本轮模型调用的 prompt 里取最后一条 user 消息文本，作为价格白名单的学员问题来源。 */
function lastUserQuestion(prompt: unknown): string {
  if (!Array.isArray(prompt)) return '';
  for (let index = prompt.length - 1; index >= 0; index -= 1) {
    const message = prompt[index] as { role?: unknown; content?: unknown } | undefined;
    if (message?.role !== 'user') continue;
    const parts = Array.isArray(message.content)
      ? message.content as { type?: unknown; text?: unknown }[]
      : [];
    return parts
      .filter(part => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text as string)
      .join(' ')
      .trim();
  }
  return '';
}
const PRODUCT_MARKER_PATTERN = /\[商品:/gu;
const PRODUCT_MARKER_VALID_PATTERN = /\[商品:[^\]\s]+\]/gu;

export function productMarkerInvalid(text: string): boolean {
  const markers = text.match(PRODUCT_MARKER_PATTERN);
  if (!markers) return false;
  const valid = text.match(PRODUCT_MARKER_VALID_PATTERN)?.length ?? 0;
  return markers.length !== valid;
}

export function createConfiguredRouteModel(route: Route, apiKey: string, options: { webSearch?: boolean; catalogGate?: boolean; reasoningEffort?: 'low' | 'medium' } = {}) {
  const makeModel = () => createRouteModel(route, {
    apiKey,
    thinking: Boolean(options.reasoningEffort),
    prepareRequestBody(body) {
      if (options.reasoningEffort) body.reasoning_effort = options.reasoningEffort;
      if (options.webSearch) body.web_search_options = {};
    },
  }).model;
  // 检测函数的可配置开关：显式传入优先，否则跟随 CATALOG_MCP_URL 环境变量。
  const catalogGate = options.catalogGate ?? hasCatalogMcp();
  return {
    specificationVersion: 'v3' as const,
    provider: route.source,
    modelId: route.model,
    supportedUrls: {},
    async doGenerate(call: Parameters<ReturnType<typeof makeModel>['doGenerate']>[0]) {
      // 价格白名单的「学员问题」取本轮调用最后一条 user 消息；多步对话时工具结果不是 user 角色，不影响。
      const question = lastUserQuestion(call.prompt);
      let result = await makeModel().doGenerate(call);
      if (!options.webSearch && !catalogGate) return result;
      let rawOutputRetries = 0;
      const violates = (text: string) =>
        (options.webSearch && RAW_SEARCH_LEAK_PATTERN.test(text)) ||
        (catalogGate && (hasForeignPrice(text, question) || productMarkerInvalid(text)));
      if (violates(generateText(result))) {
        result = await makeModel().doGenerate(call);
        rawOutputRetries = 1;
        if (violates(generateText(result))) {
          // 兜底话术不编造事实，也不透传检索日志；来源引用仍如实返回。
          result = {
            ...result,
            content: result.content.some(part => part.type === 'text')
              ? result.content.map(part => part.type === 'text' ? { ...part, text: RAW_SEARCH_LEAK_FALLBACK } : part)
              : [{ type: 'text', text: RAW_SEARCH_LEAK_FALLBACK }],
          };
        }
      }
      if (!options.webSearch) {
        // 仅货盘质检（未开联网）时不动 ark 搜索元数据，只补重试计数。
        return rawOutputRetries
          ? { ...result, providerMetadata: { ...result.providerMetadata, ark: {
            ...result.providerMetadata?.ark, rawOutputRetries } } }
          : result;
      }
      const search = readArkSearch(result.response?.body);
      return { ...result, content: [...result.content, ...search.sources],
        providerMetadata: { ...result.providerMetadata, ark: {
          ...result.providerMetadata?.ark, ...(search.count !== undefined ? { webSearchCount: search.count } : {}),
          ...(rawOutputRetries ? { rawOutputRetries } : {}),
        } } };
    },
    async doStream(call: Parameters<ReturnType<typeof makeModel>['doStream']>[0]) {
      const result = await makeModel().doStream(options.webSearch ? { ...call, includeRawChunks: true } : call);
      if (!options.webSearch) return result;
      const seen = new Set<string>();
      let count: number | undefined;
      return { ...result, stream: result.stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if (part.type === 'raw') {
            const search = readArkSearch(part.rawValue);
            if (search.count !== undefined) count = search.count;
            for (const source of search.sources) {
              if (seen.has(source.url)) continue;
              seen.add(source.url);
              controller.enqueue(source);
            }
            if (call.includeRawChunks) controller.enqueue(part);
            return;
          }
          if (part.type === 'finish' && count !== undefined) {
            controller.enqueue({ ...part, providerMetadata: { ...part.providerMetadata,
              ark: { ...part.providerMetadata?.ark, webSearchCount: count } } });
          } else controller.enqueue(part);
        },
      })) };
    },
  };
}

export function createConfiguredAgents(options: {
  configPath?: string;
  reservedIds?: readonly string[];
  resolveModel?: typeof resolveConfiguredModel;
} = {}) {
  const specs = loadAgentConfig(options.configPath);
  const reserved = new Set(options.reservedIds ?? []);
  const seen = new Set<string>();
  const agents: Record<string, Agent> = {};

  for (const spec of specs) {
    if (reserved.has(spec.id)) {
      throw new AgentConfigError('AGENT_ID_RESERVED', `id ${spec.id} 已被内置 Agent 占用，配置不能覆盖它`);
    }
    if (seen.has(spec.id)) throw new AgentConfigError('AGENT_ID_DUPLICATE', `配置里出现重复 id ${spec.id}`);
    seen.add(spec.id);

    const presets: ToolPreset[] = [];
    for (const name of spec.tools) {
      const preset = toolPresets[name];
      if (!preset) throw new AgentConfigError('AGENT_TOOL_UNKNOWN', `Agent ${spec.id} 引用了未注册的工具 ${name}`);
      presets.push(preset);
    }

    const makeTools = (context?: RequestContext): ToolsInput => Object.assign({}, ...presets.map(create => create(context)));
    const catalog = spec.tools.includes('catalog-products') && hasCatalogMcp();
    const model = (options.resolveModel ?? resolveConfiguredModel)(spec.model, {
      webSearch: spec.webSearch,
      thinking: spec.thinking,
      catalogGate: false, // 挂载商品工具时由下方逐步校验，避免同一回答重复重试。
    });
    if (catalog && typeof model === 'string') {
      throw new AgentConfigError('CATALOG_MODEL_UNSUPPORTED', `Agent ${spec.id} 的商品工具需要支持逐步校验的模型`);
    }
    const maxSteps = spec.maxSteps;
    agents[spec.id] = new Agent({
      id: spec.id,
      name: spec.name,
      description: spec.description,
      metadata: {
        audience: spec.audience,
        origin: 'agents.json',
        ...(spec.tools.length ? { toolPresets: spec.tools } : {}),
      },
      instructions: catalog ? ({ requestContext }) => {
        const context = catalogContext.safeParse(requestContext?.get(CATALOG_CONTEXT)).data;
        if (context?.version !== 2) return spec.instructions;
        const [safety] = spec.instructions.split('## 1. 你的角色与目标');
        return [safety, selectionInstructions, '上次有效条件：' + JSON.stringify(context.state ?? null), '历史卡片数据：' + JSON.stringify(context.previous ?? [])].join('\n');
      } : spec.instructions,
      tools: catalog ? ({ requestContext }) => makeTools(requestContext) : makeTools(),
      memory: createStudioMemory(spec.id),
      model,
      maxRetries: 0,
      maxProcessorRetries: 0,
      defaultOptions: {
        maxSteps,
        ...(catalog && typeof model !== 'string' ? { prepareStep: catalogSteps(model, maxSteps, () => {
          const editor = (options.resolveModel ?? resolveConfiguredModel)(COMMERCE_FLASH, { thinking: false, catalogGate: false });
          if (typeof editor === 'string') throw new AgentConfigError('CATALOG_MODEL_UNSUPPORTED', '摘要与追问需要支持函数调用的模型');
          return editor;
        }) } : {}),
        modelSettings: Object.assign(
          { temperature: spec.temperature, ...(spec.maxOutputTokens == null ? {} : { maxOutputTokens: spec.maxOutputTokens }), maxRetries: 0 },
          { forceGenerate: true, chatWithGenerate: true, chatWithNetwork: false, chatWithLegacyStream: false },
        ),
      },
    });
  }

  return agents;
}
