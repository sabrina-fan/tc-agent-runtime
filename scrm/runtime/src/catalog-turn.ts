import { isDeepStrictEqual } from 'node:util';
import { SpanType } from '@mastra/core/observability';
import { generateQuestions, generateSummary } from './catalog-delivery.js';
import { randomUUID } from 'node:crypto';
import { resolveModelConfig } from '@mastra/core/llm';
import type { ProcessInputStepArgs } from '@mastra/core/processors';
import { z } from 'zod';
import type { createRouteModel } from './route-model.js';
import {
  describeSelection, displayableText, eligibleProduct, markerIds, omitRejectedMarkers, nonPetRequest, productCount, rankProducts,
  searchKeyword, selectionPlan, productIds, stripUnsupportedEnding, unambiguousProducts, unsafeAnswer,
} from './catalog-selection.js';
import { compileSearch, stateOf } from './catalog-plan.js';
import { renderSubmission, submissionTool } from './catalog-response.js';

import { CATALOG_CONTEXT, CATALOG_PAGE_SIZE, catalogContext, catalogSchemas, productSchema, searchResultSchema } from './catalog-contract.js';
import type { Product } from './catalog-contract.js';
import { webInputSchema } from './commerce-search.js';

type Model = Pick<ReturnType<typeof createRouteModel>['model'],
  'specificationVersion' | 'provider' | 'modelId' | 'supportedUrls' | 'doGenerate' | 'doStream'>;
type Options = Parameters<Model['doGenerate']>[0];
type Content = Awaited<ReturnType<Model['doGenerate']>>['content'][number];
type ToolCall = Extract<Content, { type: 'tool-call' }>;
type Chunk = Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer T> ? T : never;
type Answer = { text: string } | { calls: ToolCall[] };
const MAX_ACTIONS = 4;
const MAX_PRODUCTS = 4;

/** 旧协议追加在用户问题后面的简短约束。只发给模型，预算、销量、编号等解析始终读用户原文。 */
export const BRIEF_INSTRUCTION = '回答控制在 150 字以内，尽量简短；商品卡上的字段不计入字数。';
// 明确要商品的问题才补推荐；「怎么选品」「推荐逻辑」这类教学问题不触发。

type PromptMessage = Options['prompt'][number];

/** 复制 prompt 并在最后一条 user 消息末尾追加约束，不改动原 prompt，避免约束文本进入解析或被重复累加。 */
function briefPrompt(prompt: Options['prompt']): Options['prompt'] {
  const index = prompt.findLastIndex(message => message.role === 'user');
  if (index < 0) return prompt;
  const message = prompt[index]!;
  const content = message.content;
  let next: typeof content;
  if (typeof content === 'string') {
    next = `${content}\n${BRIEF_INSTRUCTION}`;
  } else if (Array.isArray(content)) {
    const last = content.findLastIndex(part => part.type === 'text');
    if (last < 0) return prompt;
    next = content.map((part, position) => position === last && part.type === 'text'
      ? { ...part, text: `${part.text}\n${BRIEF_INSTRUCTION}` }
      : part) as typeof content;
  } else {
    return prompt;
  }
  const copy = [...prompt] as Options['prompt'];
  copy[index] = { ...message, content: next } as PromptMessage;
  return copy;
}

/** 只在模型调用边界追加；外层解析拿到的仍是原始 prompt。 */
function briefModel(base: Model): Model {
  return {
    ...base,
    async doGenerate(call) {
      return base.doGenerate({ ...call, prompt: briefPrompt(call.prompt) });
    },
    async doStream(call) {
      return base.doStream({ ...call, prompt: briefPrompt(call.prompt) });
    },
  };
}

const limits = new Map([['search_products', 2], ['get_product', MAX_PRODUCTS], ['list_sections', 1], ['searchCommerceWeb', 3]]);
const toolResult = z.object({ type: z.literal('json'), value: z.object({ status: z.literal('ok'), data: z.unknown() }) });
const offlineProduct = z.object({ offline: z.literal(true) });

function parseCall(name: string, raw: unknown) {
  if (name === 'search_products' || name === 'get_product' || name === 'list_sections') {
    return catalogSchemas[name].input.safeParse(raw).data;
  }
  return name === 'searchCommerceWeb' ? webInputSchema.safeParse(raw).data : undefined;
}
type ToolInput = NonNullable<ReturnType<typeof parseCall>>;

type SearchInput = z.infer<typeof catalogSchemas.search_products.input>;

function isSearch(name: string, args: ToolInput): args is SearchInput {
  return name === 'search_products' && 'limit' in args;
}

function toolKey(name: string, args: ToolInput) {
  if (isSearch(name, args)) {
    return JSON.stringify([name, { ...args, query: args.query.normalize('NFKC').toLowerCase().trim(), intent: undefined,
      clear: undefined, limit: undefined, requestedCount: undefined, offset: args.offset ?? 0 }]);
  }
  const word = 'query' in args ? args.query.normalize('NFKC').toLowerCase().replace(/\s+/gu, '') : undefined;
  return JSON.stringify([name, word, 'id' in args && args.id, 'platform' in args && args.platform, 'scope' in args && args.scope]);
}

// 只信任 Mastra 本次执行过的步骤。对话历史里的商品标记、用户消息和模型自述都不是查库凭证。
function currentTurn(steps: ProcessInputStepArgs['steps'], context?: z.infer<typeof catalogContext>) {
  const structured = context?.version === 2;
  const candidates = new Map<number, Product>();
  const verified = new Map<number, Product>();
  const unavailableIds = new Map<number, 'offline' | 'missing'>();
  const calls = steps.flatMap(step => step.toolCalls);
  const used = new Set<string>();
  const remaining = new Map(limits);
  let left = structured ? context.maxCallsPerRequest || Infinity : MAX_ACTIONS;
  if (structured) for (const name of Object.keys(catalogSchemas)) remaining.set(name, Infinity);
  let failures = 0;
  // 持久化用户的首个选品计划，后续换词、排序、核对编号只影响本轮检索。
  let plan: ReturnType<typeof stateOf> | undefined;
  let exhausted = false;
  let nextOffset: number | undefined;
  let hasNext = false;
  let searched = false;
  let executed: SearchInput | undefined;
  for (const call of calls) {
    if (!structured || call.toolName in catalogSchemas) left--;
    const input = parseCall(call.toolName, call.input);
    if (call.toolName === 'search_products') {
      searched = true;
      executed = input && isSearch(call.toolName, input) ? input : undefined;
      if (executed && !executed.includeIds && !plan) {
        plan = stateOf(executed);
        delete plan.offset;
      }
    }
    if (input) used.add(toolKey(call.toolName, input));
    remaining.set(call.toolName, (remaining.get(call.toolName) ?? 0) - 1);
  }
  for (const result of steps.flatMap(step => step.toolResults)) {
    if (result.providerExecuted || result.toolName === 'searchCommerceWeb') continue;
    const parsed = toolResult.safeParse(result.output);
    if (!parsed.success) { failures++; continue; }
    if (!structured) failures = 0;
    if (result.toolName === 'search_products') {
      const search = searchResultSchema.safeParse(parsed.data.value.data);
      if (search.success) {
        const { items, hasMore, offset } = search.data;
        hasNext = hasMore === true;
        exhausted = !hasNext && (hasMore === false || search.data.total === 0);
        nextOffset = items.length && offset !== undefined ? offset + items.length : undefined;
        const input = parseCall(result.toolName, result.input);
        if (plan && input && isSearch(result.toolName, input) && !input.includeIds
          && !input.replacePrevious && input.salesOrder !== 'random' && nextOffset !== undefined) {
          const scope = stateOf(input);
          delete scope.offset;
          const { offset: _cursor, ...original } = plan;
          if (isDeepStrictEqual(scope, original)) plan.offset = nextOffset;
        }
        for (const item of items) candidates.set(item.id, item);
      } else if (structured) failures++;
    } else if (result.toolName === 'get_product') {
      const item = productSchema.safeParse(parsed.data.value.data);
      const input = catalogSchemas.get_product.input.safeParse(result.input);
      if (!input.success) continue;
      if (item.success && item.data.id === input.data.id) verified.set(item.data.id, item.data);
      else if (parsed.data.value.data === null) unavailableIds.set(input.data.id, 'missing');
      else if (offlineProduct.safeParse(parsed.data.value.data).success) unavailableIds.set(input.data.id, 'offline');
      else failures++;
    }
  }
  const plannedCount = plan ? plan.requestedCount ?? 1 : undefined;
  const activePlan = executed && !executed.includeIds ? stateOf(executed) : undefined;
  const pageable = executed && !executed.includeIds && !executed.replacePrevious && executed.salesOrder !== 'random';
  if (activePlan && !pageable) delete activePlan.offset;
  if (activePlan && pageable && nextOffset !== undefined) activePlan.offset = nextOffset;
  const more = pageable && hasNext && nextOffset !== undefined;
  const onlyEmptySearch = !candidates.size && calls.length > 0 && calls.every(c => c.toolName === 'search_products');
  const queriedCatalog = calls.some(c => c.toolName !== 'searchCommerceWeb');
  // 编号核对与历史详情可以一次核对多款，没有普通选品计划时按实际核实的编号计数。
  const requestedCount = plannedCount ?? Math.max(1, new Set([...candidates.keys(), ...verified.keys()]).size);
  // 换款和无关键词的全范围筛选已查尽。开放关键词仍可换同义词，复合需求仍可查其他品类。
  const emptyComplete = onlyEmptySearch && !failures && exhausted && activePlan !== undefined
    && (executed?.replacePrevious || !activePlan.query);
  return { plan, activePlan, more, used, remaining, requestedCount, plannedCount, emptyComplete, searched, candidates, verified, unavailableIds, onlyEmptySearch, queriedCatalog, failures, left };
}
type Turn = ReturnType<typeof currentTurn>;

function eligibleInTurn(product: Product, question: string) {
  return eligibleProduct(product, question, 0)
    || (productCount(question, false) === 2 && eligibleProduct(product, question, 1));
}

function acceptCalls(turn: Turn, active: string[], proposed: ToolCall[], ids: Set<number>, question: string, structured?: z.infer<typeof catalogContext>,
  report?: (code: string, detail: Record<string, unknown>, input?: unknown) => void) {
  const remaining = new Map(turn.remaining);
  const used = new Set(turn.used);
  const accepted: ToolCall[] = [];
  let slots = turn.left;
  for (const call of proposed) {
    const consumesSlot = !structured || call.toolName in catalogSchemas;
    const name = call.toolName;
    let raw: unknown;
    const reject = (code: string, id?: number) => report?.(code, { tool: name, id }, raw);
    if (consumesSlot && slots <= 0) { reject('exhausted'); continue; }
    const left = remaining.get(name) ?? 0;
    if (call.providerExecuted || !active.includes(name)) { reject('inactive_tool'); continue; }
    if (left < 1) { reject('exhausted'); continue; }
    try { raw = JSON.parse(call.input); } catch { reject('invalid_arguments'); continue; }
    let input = parseCall(name, raw);
    if (!input) { reject('invalid_arguments'); continue; }
    if ('id' in input) {
      const allowed = structured || ids.size ? ids : turn.candidates;
      if (!allowed.has(input.id)) { reject('unknown_reference', input.id); continue; }
      const candidate = turn.candidates.get(input.id);
      if (!structured && !ids.size && candidate && selectionPlan(question).range && !eligibleInTurn(candidate, question)) continue;
    }
    if (isSearch(name, input)) {
      if (structured) {
        const prior = turn.activePlan ?? structured.state;
        if (!input.includeIds && input.intent === 'next') {
          // 本轮内翻页要求还有下一页；跨轮续翻只要求会话状态里有偏移。
          if (prior?.offset === undefined || (turn.searched && !turn.more)) { reject('no_next_page'); continue; }
        }
        // 同一条查询由 toolKey 去重；换排序、换筛选条件是新的查询，不能因为关键词相同就丢掉。
        // 两端、双指标对比正需要同一关键词的两次不同排序。
        input = compileSearch(input, prior);
      } else {
        const { range, rest, filters } = selectionPlan(question);
        // 只补模型没填的确定性约束，不覆盖模型已经选好的检索参数。
        if (filters.maxPriceCents !== undefined && input.maxPriceCents === undefined) input.maxPriceCents = filters.maxPriceCents;
        if (filters.salesOrder && input.salesOrder === undefined && input.sortBy === undefined) input.salesOrder = filters.salesOrder;
        if (range) {
          // 销量数字以用户原话换算后的区间为准，统一单位。
          delete input.minSales30d;
          delete input.maxSales30d;
          Object.assign(input, range);
        }
        const keyword = searchKeyword(input.query, rest);
        input.query = range && !rest.includes(keyword.toLowerCase()) ? '' : keyword;
      }
      if (typeof raw === 'object' && raw !== null && !('limit' in raw)) input.limit = CATALOG_PAGE_SIZE;
      // 合并上轮条件后可能出现区间冲突。其他工具的参数没有改动。
      if (!catalogSchemas.search_products.input.safeParse(input).success) { reject('invalid_arguments'); continue; }
    }
    const key = toolKey(name, input);
    if (used.has(key) || accepted.some(c => c.toolCallId === call.toolCallId)) {
      reject('repeated_call', 'id' in input ? input.id : undefined);
      continue;
    }
    used.add(key);
    remaining.set(name, left - 1);
    if (consumesSlot) slots--;
    accepted.push({ ...call, input: JSON.stringify(input) });
  }
  return accepted;
}

function checkProducts(ids: number[]): ToolCall[] {
  return ids.map(id => ({
    type: 'tool-call', toolName: 'get_product', toolCallId: `check-${randomUUID()}`, input: JSON.stringify({ id }),
  }));
}

function lastQuestion(prompt: Options['prompt']) {
  return prompt.findLast(m => m.role === 'user')?.content
    .filter(part => part.type === 'text').map(part => part.text).join(' ') ?? '';
}

function isGreetingOrIdentity(question: string) {
  const plain = question.replace(/[\s，,。！？!?、～~]/gu, '');
  return /^(?:你好|您好|哈喽|嗨|hello|hi)$/iu.test(plain)
    || /^(?:你好|您好|哈喽|嗨)?(?:你|您)(?:是(?:谁|哪位|什么助手|什么机器人)?|叫什么(?:名字)?|能做什么)[呀啊呢]?$/u.test(plain);
}

const noMatch = '按你的条件，暂时没核实到合适的商品。我先不推其他款。';
const unavailable = '暂时查不了商品，请稍后再试。';
const emptyReply = '这次没能生成回答，请稍后再试。';
const onlyPets = '我们只做宠物类商品。你想了解猫用品还是狗用品？';
// 提交校验的原因码翻译成人能读的一句话，模型据此自己纠正。
const reasonTexts: Record<string, string> = {
  schema_invalid: '字段格式不符合 submit_answer 的 schema',
  kind_items_mismatch: 'kind 与 items 不一致：推荐必须带商品，其他 kind 不带商品',
  incomplete_search: '查询未完成，有有效商品可提交已核实结果，否则用 unavailable',
  unavailable_without_failure: '本轮没有工具故障，不能用 unavailable',
  no_match_without_query: '本轮没有查库，不能用 no_match',
  product_unavailable: '商品已下架或该编号不存在',
  unverified_product: '编号不在本轮核实结果里',
  duplicate_product: '同一商品编号重复提交',
  reason_has_marker: '理由里不能写商品标记',
  unknown_reference: '该编号不在本轮候选、历史卡片或学员指定范围内。需要新商品时先搜索',
  repeated_call: '这项查询已经执行，请使用已有结果',
  invalid_arguments: '工具参数不符合声明，请按工具定义填写',
  no_next_page: '没有可继续的下一页，请使用已有结果',
  inactive_tool: '当前步骤不可调用该工具，请使用现有结果或本步提供的工具',
  exhausted: '本轮该工具的调用次数已用完',
  empty_text: '正文为空',
  no_valid_product: '没有可提交的商品',
  text_has_marker: '正文里不能写商品标记',
};
// 仅旧版文本协议使用。
function strictFacts() {
  return process.env.SCRM_CATALOG_FACTS === 'strict';
}

/** 旧回答偶尔只写商品全名。完整且唯一命中的标题先作为候选，仍须通过相同的详情核验。 */
function addMissingMarker(products: Product[], text: string) {
  if (markerIds(text).length || !/推荐|选|带|这款|这件|找到|建议|试试/u.test(text)) return text;
  for (const { title, id } of products) {
    if (title.length < 4 || !text.includes(title) || products.some(p => p.title === title && p.id !== id)) continue;
    text = text.replace(title, () => `${title}[商品:${id}]`);
  }
  return text;
}

function decide(
  turn: Turn, active: string[], prompt: Options['prompt'], text: string, calls: ToolCall[], final: boolean,
): Answer | undefined {
  const question = lastQuestion(prompt);
  if (nonPetRequest(question)) return { text: onlyPets };
  // 只拦截整句都是问候或身份提问的误调用，带有具体选品要求的复合问题仍按原流程处理。
  if (calls.length && isGreetingOrIdentity(question)) return final ? { text: emptyReply } : undefined;
  // 故障和空结果由本轮查询判定，不能把模型复述的提示当作查询凭据。
  if (!calls.length && !turn.failures && !turn.onlyEmptySearch
    && (text.trim() === unavailable || text.trim() === noMatch)) {
    return final ? { text: emptyReply } : undefined;
  }
  // 普通回答无需选品或补查。仍拦截空答、未核实的商品数据和异常标记。
  if (!turn.queriedCatalog && !calls.length && !markerIds(text).length) {
    if (/商品卡/u.test(text)) text = stripUnsupportedEnding(text);
    if (!unsafeAnswer(text, question, false, [], { facts: strictFacts() })) return { text };
    return final ? { text: emptyReply } : undefined;
  }
  const { wanted: ids, excluded } = productIds(question);
  // 历史只用于排除已推荐的款，不能用来绕过本轮查库。
  // 点名查单件时，以本轮确定的业务状态为准，不能把下架、查无此号和查询故障混为一谈。
  for (const [id, status] of turn.unavailableIds) {
    excluded.add(id);
    if (ids.size === 1 && ids.has(id)) {
      return { text: status === 'offline' ? '这个编号对应的商品已下架，暂时不能推荐。' : '没查到这个编号对应的商品，请核对商品编号。' };
    }
  }
  if (/换(?:一|个|成|款)|不要刚才|除了刚才|还有别的|不重复/u.test(question) && !ids.size) {
    for (const message of prompt) {
      if (message.role !== 'assistant') continue;
      for (const part of message.content) {
        if (part.type === 'text') for (const id of markerIds(part.text)) excluded.add(id);
      }
    }
  }
  const products = [...turn.candidates.values()].filter(p => !excluded.has(p.id))
    .map(p => turn.verified.get(p.id) ?? p);
  const plan = selectionPlan(question);
  if (plan.direct) {
    const selected = [...turn.candidates.keys()].slice(0, plan.count);
    const markers = markerIds(text);
    if (calls.length || markers.length !== selected.length || selected.some((id, i) => id !== markers[i])) {
      return final ? { text: emptyReply } : undefined;
    }
  }
  const ranked = ids.size || plan.direct ? undefined : rankProducts(products, question);
  const count = ids.size ? Math.min(MAX_PRODUCTS, ids.size) : productCount(question, ranked !== undefined);
  const best = ranked?.slice(0, count).map(p => p.id);
  const eligible = (p: Product, i: number) =>
    !excluded.has(p.id) && (ids.size ? ids.has(p.id) : turn.candidates.has(p.id))
    && eligibleProduct(p, question, i);

  // 已明确指定排序字段，先按可比候选纠正详情查询，避免用掉两次额度后才发现选错了比较项。
  if (best?.length && calls.some(c => c.toolName === 'get_product')) {
    calls = [...calls.filter(c => c.toolName !== 'get_product'), ...checkProducts(best)];
  }
  const allowed = acceptCalls(turn, active, calls, ids, question);
  if (allowed.length) return { calls: allowed };

  if (turn.failures && !turn.verified.size) return { text: unavailable };
  // 检索可先换词。收尾时若唯一依据是空列表，就没有任何商品可以描述或作为替代品。
  if (turn.onlyEmptySearch) return { text: noMatch };
  const known = [...new Map([...turn.candidates, ...turn.verified]).values()];
  text = stripUnsupportedEnding(addMissingMarker(known, text));
  const filtered = omitRejectedMarkers(text, known);
  const rejected = filtered !== text;
  const markers = markerIds(filtered);
  const rejectedIds = new Set(markerIds(text).filter(id => !markers.includes(id)));
  text = filtered;
  const requested = [...new Set(markers)].slice(0, count);
  let chosen = requested.length ? best ?? requested : [];
  // 只有两个位置各有唯一标题依据时，才尝试补齐漏选或错序的搭配。不能把拒绝或举例转为推荐。
  const completePair = count === 2 && !best && markers.length > 0 && !ids.size
    && !/反例|举例|不建议|不推荐|不适合|不能带|已下架|超(?:出)?预算|不符合/u.test(text);
  const pair = completePair ? unambiguousProducts(products.filter(p => !rejectedIds.has(p.id)), question, count) : [];
  const repairPair = pair.length === 2 && pair.some((id, index) => id !== requested[index]);
  if (repairPair) chosen = pair;
  if (final && !text.trim() && !turn.failures && !rejected) {
    chosen = best ?? unambiguousProducts(products, question, count);
  }
  if (!calls.length && (!rejected || requested.length)) {
    const missing = chosen.filter((id, i) => {
      const candidate = turn.candidates.get(id);
      return !turn.verified.has(id) && (ids.has(id) || (candidate && eligible(candidate, i)));
    });
    const checks = acceptCalls(turn, active, checkProducts(missing), ids, question);
    if (checks.length) return { calls: checks };
  }

  const safe = chosen.filter((id, index) => {
    const item = turn.verified.get(id);
    return item && !rejectedIds.has(id) && eligible(item, index);
  });
  const selected = safe.map(id => turn.verified.get(id)!);
  const distinct = new Set(selected.map(p => p.title)).size === safe.length;
  const exact = distinct && safe.length === markers.length && safe.every((id, i) => id === markers[i]);
  // 只有标题无法确定商品编号，拒绝和同名歧义不能作为推荐。
  const implicitCard = !markers.length && known.some(p => p.title.length >= 2 && text.includes(p.title));
  const missingSelection = !markers.length && known.length > 0 && /推荐|选一款|给我|帮我选|找一款|提供/u.test(question)
    && !/不推荐|不要推荐|不用推荐|不发商品卡/u.test(question)
    && !/没有|未找到|没找到|不符合|无法|不能|不推荐|不合适|不满足|下架|不建议|暂时没有/u.test(text)
    && !/[？?]/u.test(text);
  if (!calls.length && !missingSelection && !rejected && !implicitCard && exact
    && !unsafeAnswer(text, question, known.length > 0, selected, { facts: strictFacts() })) {
    const visible = turn.used.size ? text.replace(/(?:预选)?货盘/gu, '商品列表') : text;
    return { text: markers.length ? displayableText(visible, markers.length) : visible };
  }
  if (!final && !(rejected && exact && safe.length)) return;
  if (!calls.length && distinct && safe.length && safe.length === chosen.length) {
    return { text: describeSelection(selected, question, Boolean(ranked)) };
  }
  return { text: turn.failures ? unavailable : emptyReply };
}

type Generation = Awaited<ReturnType<Model['doGenerate']>>;
type Usage = Generation['usage'];

// 两次模型请求在 Mastra 中合为同一步。不能用纠正请求覆盖首轮用量，也不能把缺报当成零消耗。
function combinedUsage(a: Usage, b: Usage): Usage {
  const sum = (x?: number, y?: number) => x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  return {
    inputTokens: {
      total: sum(a.inputTokens.total, b.inputTokens.total),
      noCache: sum(a.inputTokens.noCache, b.inputTokens.noCache),
      cacheRead: sum(a.inputTokens.cacheRead, b.inputTokens.cacheRead),
      cacheWrite: sum(a.inputTokens.cacheWrite, b.inputTokens.cacheWrite),
    },
    outputTokens: {
      total: sum(a.outputTokens.total, b.outputTokens.total),
      text: sum(a.outputTokens.text, b.outputTokens.text),
      reasoning: sum(a.outputTokens.reasoning, b.outputTokens.reasoning),
    },
  };
}

type Checked = Pick<Generation, 'usage' | 'finishReason'> & { answer?: Answer };
function checked(answer: Answer, usage: Usage): Checked {
  const reason = 'calls' in answer ? 'tool-calls' : 'stop';
  return { answer, usage, finishReason: { unified: reason, raw: reason } };
}

// 确定性步骤仍经 Mastra 执行真实工具，保留取消、限流、请求编号与工具审计。
function plannedStep(turn: Turn, active: string[], question: string): Answer | undefined {
  const { direct, filters, count, range } = selectionPlan(question);
  if (!range) return;
  if ((filters.minSales30d ?? 0) > (filters.maxSales30d ?? 2147483647) || (filters.maxSales30d ?? 0) < 0) {
    return { text: '销量下限高于上限，请确认要筛选的范围。' };
  }
  // 模型负责复合检索词。搜索命中只证明相关性，必须再按选品条件过滤才是可推荐候选。
  if (!direct) {
    if (!turn.searched || turn.failures || !turn.candidates.size || productIds(question).wanted.size) return;
    if (![...turn.candidates.values()].some(item => eligibleInTurn(item, question))) return { text: noMatch };
    return;
  }
  if (turn.failures) return { text: unavailable };
  if (!turn.queriedCatalog) {
    const search: ToolCall = { type: 'tool-call', toolName: 'search_products', toolCallId: randomUUID(),
      input: JSON.stringify({ query: '', ...filters, limit: count }) };
    const calls = acceptCalls(turn, active, [search], new Set(), question);
    return calls.length ? { calls } : { text: unavailable };
  }
  if (!turn.candidates.size) return { text: noMatch };
  const ids = [...turn.candidates.keys()].slice(0, count);
  if (!turn.verified.size && !turn.unavailableIds.size) {
    const calls = acceptCalls(turn, active, checkProducts(ids), new Set(), question);
    return calls.length ? { calls } : { text: unavailable };
  }
  if (!ids.every((id, index) => {
    const product = turn.verified.get(id);
    return product && eligibleProduct(product, question, index);
  })) return { text: noMatch };
}

function plannedGeneration(answer: Answer): Generation {
  const usage: Usage = {
    inputTokens: { total: 0, cacheRead: 0, cacheWrite: 0, noCache: 0 },
    outputTokens: { total: 0, reasoning: 0, text: 0 },
  };
  return { content: 'calls' in answer ? answer.calls : [{ type: 'text', text: answer.text }],
    usage, finishReason: checked(answer, usage).finishReason, warnings: [] };
}

function plannedStream(answer: Answer, generation = plannedGeneration(answer)) {
  const { usage, finishReason } = generation;
  return { stream: new ReadableStream<Chunk>({ start(controller) {
    controller.enqueue({ type: 'stream-start', warnings: [] });
    if ('calls' in answer) {
      for (const call of answer.calls) controller.enqueue(call);
    } else {
      const id = randomUUID();
      controller.enqueue({ type: 'text-start', id });
      controller.enqueue({ type: 'text-delta', id, delta: answer.text });
      controller.enqueue({ type: 'text-end', id });
    }
    controller.enqueue({ type: 'finish', usage, finishReason });
    controller.close();
  } }) };
}

function guardModel(base: Model, turn: Turn, active: string[], state: ProcessInputStepArgs['state']): Model {
  function prepare(call: Options) {
    call.abortSignal?.throwIfAborted();
    const question = lastQuestion(call.prompt);
    const planned = plannedStep(turn, active, question);
    if (planned || !turn.verified.size) return { planned, call };
    const evidence = '只根据本轮已核实的商品字段解释匹配原因。近30天销量是累计件数，不能据此断言复购、销量趋势、好卖或收益。没有视频数据时不承诺配套视频。';
    if (!selectionPlan(question).direct) {
      const grounded: Options = { ...call, prompt: [{ role: 'system', content: evidence }, ...call.prompt] };
      return { planned, call: grounded };
    }
    const markers = [...turn.candidates.keys()].filter(id => turn.verified.has(id)).map(id => '[商品:' + id + ']').join(' ');
    const instruction = evidence + '本轮选品和详情核实已完成。请按顺序为每件商品简短说明推荐理由，每个标记恰好写一次：' + markers
      + '。不要再调用工具，不写价格、佣金或销量数字。';
    const finalCall: Options = { ...call, tools: [], toolChoice: { type: 'none' },
      prompt: [{ role: 'system', content: instruction }, ...call.prompt] };
    return { planned, call: finalCall };
  }
  // 先校验整步，避免先将未核实的半个记号或价格发给工作台，随后才发现工具失败。
  async function check(call: Options, text: string, calls: ToolCall[], usage: Usage): Promise<Checked> {
    call.abortSignal?.throwIfAborted();
    const answer = decide(turn, active, call.prompt, text, calls, state.catalogCorrected === true);
    if (answer) return checked(answer, usage);
    state.catalogCorrected = true;
    const correction = !turn.queriedCatalog
      ? '请用中文直接回答用户最后的问题，不调用工具。本轮没有查到可引用的数据，不要编造查询结果、服务故障或操作回执。信息不足时只追问必要条件。'
      : '停止调用工具。请直接用中文回答，不写价格、佣金、销量数字。只能用本轮逐件核实且符合学员要求的商品，'
      + '每件只写一次 [商品:数字编号]，最多两件。没有符合条件的就说明情况，不给商品标记或完整商品标题。';
    const retry = await base.doGenerate({ ...call, tools: [], toolChoice: { type: 'none' },
      prompt: [{ role: 'system', content: correction }, ...call.prompt] });
    call.abortSignal?.throwIfAborted();
    const total = combinedUsage(usage, retry.usage);
    if (retry.finishReason.unified === 'tool-calls') return checked({ text: emptyReply }, total);
    if (retry.finishReason.unified !== 'stop') return { finishReason: retry.finishReason, usage: total };
    if (retry.content.some(p => p.type === 'tool-call')) return checked({ text: emptyReply }, total);
    const revised = retry.content.filter(p => p.type === 'text').map(p => p.text).join('');
    // 纠正时不给模型工具。正文确定了已搜索的商品时仍可以通过正常循环补查详情，计入本轮限额。
    return checked(decide(turn, active, call.prompt, revised, [], true) ?? { text: emptyReply }, total);
  }

  return {
    ...base,
    async doGenerate(call) {
      const next = prepare(call);
      if (next.planned) return plannedGeneration(next.planned);
      call = next.call;
      const result = await base.doGenerate(call);
      if (result.finishReason.unified !== 'stop' && result.finishReason.unified !== 'tool-calls') {
        return { ...result, content: [] };
      }
      const text = result.content.filter(p => p.type === 'text').map(p => p.text).join('');
      const { answer, usage, finishReason } = await check(call, text, result.content.filter(p => p.type === 'tool-call'), result.usage);
      const content: Content[] = !answer ? [] : 'calls' in answer ? answer.calls : [{ type: 'text', text: answer.text }];
      if (answer && 'text' in answer && answer.text === text) content.push(...result.content.filter(p => p.type === 'source'));
      return { ...result, content, usage, finishReason };
    },
    async doStream(call) {
      const next = prepare(call);
      if (next.planned) return plannedStream(next.planned);
      call = next.call;
      const result = await base.doStream(call);
      const calls: ToolCall[] = [];
      const sources: Chunk[] = [];
      let text = '';
      let failed = false;
      return { ...result, stream: result.stream.pipeThrough(new TransformStream<Chunk, Chunk>({
        async transform(part, controller) {
          if (part.type === 'text-delta') text += part.delta;
          else if (part.type === 'tool-call') calls.push(part);
          else if (part.type === 'source') sources.push(part);
          else if (part.type === 'error') { failed = true; controller.enqueue(part); }
          else if (part.type === 'finish' && !failed
            && (part.finishReason.unified === 'stop' || part.finishReason.unified === 'tool-calls')) {
            const { answer, usage, finishReason } = await check(call, text, calls, part.usage);
            if (answer && 'calls' in answer) {
              for (const c of answer.calls) controller.enqueue(c);
            } else if (answer) {
              const id = randomUUID();
              controller.enqueue({ type: 'text-start', id });
              controller.enqueue({ type: 'text-delta', id, delta: answer.text });
              controller.enqueue({ type: 'text-end', id });
              if (answer.text === text) for (const source of sources) controller.enqueue(source);
            }
            controller.enqueue({ ...part, usage, finishReason });
          } else if (part.type === 'stream-start' || part.type === 'response-metadata' || part.type === 'finish') {
            controller.enqueue(part);
          }
        },
      })) };
    },
  };
}

export function catalogSteps(model: Model, maxSteps: number, editor: () => Model) {
  return async ({ steps, stepNumber, tools, activeTools, state, requestContext, writer, tracingContext }: ProcessInputStepArgs) => {
    const context = catalogContext.safeParse(requestContext?.get(CATALOG_CONTEXT)).data;
    const turn = currentTurn(steps, context);
    const done = stepNumber >= maxSteps - 1 || (context?.version !== 2 && turn.left <= 0) || turn.failures >= 2 || state.catalogCorrected === true;
    const active = done ? [] : (activeTools ?? Object.keys(tools ?? {}))
      .filter(name => (turn.remaining.get(name) ?? 0) > 0 && (turn.left > 0 || !(name in catalogSchemas)));
    // 长度交给提示词判断，不再在模型调用边界硬追加约束；同层记录本步耗时用于定位首字延迟。
    const timed = timingModel(model, context?.requestId,
      context?.version === 2 ? 'v2' : 'legacy', stepNumber, active.length);
    const guarded = await resolveModelConfig(context?.version === 2
      ? selectionModel(timed, turn, active, writer, context, editor, tracingContext)
      : guardModel(briefModel(timed), turn, active, state));
    if (guarded.specificationVersion !== 'v3') throw new Error('CATALOG_MODEL_UNSUPPORTED');
    return { model: guarded, activeTools: active, ...(active.length ? {} : { toolChoice: 'none' as const }) };
  };
}

/** 在模型调用外层计时，不改变任何返回内容。 */
function timingModel(base: Model, requestId: string | undefined, path: string, stepNumber: number, activeToolCount: number): Model {
  const log = (modelMs: number, firstChunkMs: number | null) => {
    console.warn(JSON.stringify({ source: 'catalog-timing', path, requestId: requestId ?? null, stepNumber,
      modelMs, firstChunkMs, activeToolCount }));
  };
  return {
    ...base,
    async doGenerate(call) {
      const started = Date.now();
      const result = await base.doGenerate(call);
      log(Date.now() - started, null);
      return result;
    },
    async doStream(call) {
      const started = Date.now();
      const result = await base.doStream(call);
      let firstChunkMs: number | null = null;
      const reader = result.stream.getReader();
      const stream = new ReadableStream<Chunk>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            log(Date.now() - started, firstChunkMs);
            controller.close();
            return;
          }
          firstChunkMs ??= Date.now() - started;
          controller.enqueue(value);
        },
        async cancel(reason) {
          log(Date.now() - started, firstChunkMs);
          await reader.cancel(reason);
        },
      });
      return { ...result, stream };
    },
  };
}

function selectionModel(base: Model, turn: Turn, active: string[], writer: ProcessInputStepArgs['writer'],
  context: z.infer<typeof catalogContext>, editor: () => Model, tracing?: ProcessInputStepArgs['tracingContext']): Model {
  async function run(call: Options, streaming = false) {
    const question = lastQuestion(call.prompt);
    const prompt = [...call.prompt];
    // 可查询的编号与可发卡的证据分开。历史引用只授权查详情。
    const detailIds = new Set([...productIds(question).wanted, ...turn.candidates.keys(),
      ...(context.previous ?? []).map(item => item.id)]);
    for (const id of turn.verified.keys()) detailIds.delete(id);
    for (const id of turn.unavailableIds.keys()) detailIds.delete(id);
    const pages = context.pageRoutes ?? [];
    const submitTool = submissionTool(turn.plannedCount, pages.map(page => page.key));
    if (pages.length) prompt.push({ role: 'system', content:
      `本小程序可以打开的入口为 ${JSON.stringify(pages)}。学员找页面时在 pageKeys 选对应的 key，正文可引导点击下方入口。`
      + '作品页可看本机下载的素材和账号成片，帮助中心在我的页面。多个入口都问到就都选。'
      + '只选用户主动寻找的目标。用户问的功能不在清单中时，pageKeys 必须为空，不要用其他入口代替，也不要推荐帮助中心。泛聊、拍摄教学和纯选品也填空数组。不要虚构菜单。' });
    let submitOnly = Boolean(turn.emptyComplete || turn.failures);
    const availableTools = detailIds.size ? active : active.filter(name => name !== 'get_product');
    if (turn.emptyComplete) prompt.push({ role: 'system', content: '本轮检索成功，当前条件下没有匹配商品且已查完。提交 no_match，说明实际查询范围，保留用户条件。' });
    else if (turn.plannedCount) prompt.push({ role: 'system', content: `本轮合计最多推荐 ${turn.plannedCount} 款。只引用实际存在的字段。` });
    if (turn.failures) prompt.push({ role: 'system', content: '部分查询失败。已有足够证据时仅提交已核实的商品，并说明查询范围。无法回答时用 unavailable。' });
    else if (Number.isFinite(turn.left)) prompt.push({ role: 'system', content: turn.left > 0
      ? `本轮商品工具共还可调用 ${turn.left} 次，批量调用逐项计数。已有足够结果就提交。`
      : '本轮商品查询已结束，基于现有证据提交回答。' });
    // 召回不足时明确告诉模型可以换词重搜，而不是逼它对不足的候选硬作答。
    if (turn.searched && !turn.emptyComplete && !turn.failures && turn.candidates.size < turn.requestedCount
      && active.includes('search_products')) {
      prompt.push({ role: 'system', content: `当前只检索到 ${turn.candidates.size} 款，用户想要 ${turn.requestedCount} 款。`
        + (turn.more ? '还有下一页，使用 intent=next 沿用条件继续查询，合并各页后提交。' : '保留用户指定的品类、价格、销量等条件，可换同义词或更宽泛的搜索词查询，或说明实际匹配情况后提交。') });
    }
    let total: Usage | undefined;
    const gate = (gateName: string, reasonCode: string, retryAttempt: number, detail: Record<string, unknown> = {}) => {
      console.warn(JSON.stringify({ source: 'catalog-gate', path: 'v2', gate: gateName, reasonCode, requestId: context.requestId,
        retryAttempt, verifiedProductCount: turn.verified.size, requestedCount: turn.requestedCount, ...detail }));
    };
    const finish = (answer: Answer) => ({ answer, generation: { ...plannedGeneration(answer), usage: total! } });
    async function deliver(reply: NonNullable<ReturnType<typeof renderSubmission>>) {
      const { text: draft, pageKeys, ...selection } = reply;
      const navigation = context.pageRoutes ? { pageKeys: pageKeys ?? [] } : {};
      const { requestId, incremental } = context;
      const envelope = { version: 2, requestId };
      let text = draft;
      let suggestions: string[] = [];
      if (reply.kind === 'answer' || reply.kind === 'recommend') {
        const model = editor();
        const history = call.prompt.filter(m => m.role === 'user').flatMap(m =>
          m.content.flatMap(part => part.type === 'text' ? [part.text] : []));
        const data = { question, kind: reply.kind, answer: draft };
        const span = tracing?.currentSpan?.createChildSpan({
          type: SpanType.GENERIC, name: 'xiaota.delivery', entityName: 'xiaota.delivery', input: draft, metadata: { requestId, model: model.modelId },
        });
        // 外层 Mastra 只统计主模型，两个并行调用单独计量。
        async function generate<T extends { usage: Usage }>(stage: string, action: () => Promise<T>) {
          const child = span?.createChildSpan({
            type: SpanType.MODEL_GENERATION, name: stage, entityName: stage,
            attributes: { model: model.modelId, provider: model.provider }, metadata: { stage, requestId },
          });
          try {
            const result = await action();
            const { usage, ...output } = result;
            child?.end({ output: { object: output }, attributes: { usage: {
              inputTokens: usage.inputTokens.total, outputTokens: usage.outputTokens.total,
            } } });
            return result;
          } catch (error) {
            child?.error({ error: error as Error });
            throw error;
          }
        }
        const stop = new AbortController();
        const signal = call.abortSignal ? AbortSignal.any([call.abortSignal, stop.signal]) : stop.signal;
        // 追问独立失败，不能占满整轮等待时间或让已完成的摘要失效。
        const questionSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
        const next = generate('xiaota.questions', () =>
          generateQuestions(model, JSON.stringify({ ...data, history: history.slice(0, -1) }), questionSignal)).catch(() => {
          if (!signal.aborted) gate('suggest_questions', questionSignal.aborted ? 'timeout' : 'failed', 0);
          return undefined;
        });
        let first = true;
        try {
          const summary = await generate('xiaota.summary', () => generateSummary(model, JSON.stringify(data), signal, async delta => {
            if (!streaming || !incremental || !writer || (!first && reply.kind === 'recommend')) return;
            signal.throwIfAborted();
            await writer.custom({ type: 'data-catalog-part', data: {
              ...envelope, kind: reply.kind, products: reply.products.slice(0, 1), text: delta,
            } });
            first = false;
          }));
          text = summary.text;
          const questions = await next;
          signal.throwIfAborted();
          if (questions) suggestions = questions.suggestions;
          span?.end({ output: { text, suggestions } });
        } catch (error) {
          stop.abort();
          span?.error({ error: error as Error });
          throw error;
        }
      }
      if (incremental && suggestions.length) {
        await writer?.custom({ type: 'data-catalog-suggestions', data: { requestId, suggestions } });
      }
      await writer?.custom({ type: 'data-catalog', data: { ...envelope, ...selection, ...navigation, suggestions: incremental ? [] : suggestions } });
      return finish({ text });
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      call.abortSignal?.throwIfAborted();
      // 工具可见即可调用，非法参数仍由 acceptCalls 按候选池与限额拒绝。
      const tools = submitOnly ? [] : (call.tools ?? []).filter(tool =>
        tool.type !== 'function' || availableTools.includes(tool.name));
      // submit_answer 是回复通道。模型可直接提交，不要求搜索或访问 MCP。
      const options: Options = { ...call, tools: [...tools, submitTool], toolChoice: { type: submitOnly ? 'required' : 'auto' }, prompt };
      const reasons: string[] = [];
      const rejectedInputs: unknown[] = [];
      const report = (reasonCode: string, detail?: Record<string, unknown>, input?: unknown) => {
        if (reasonCode === 'too_many_products') submitOnly = true;
        if (input !== undefined) rejectedInputs.push(input);
        const tool = detail?.tool ? detail.tool + ' ' : '';
        const id = detail?.id === undefined ? '' : '，id=' + detail.id;
        const reason = reasonCode === 'too_many_products' ? `请从已核实商品中重新选择，合计最多 ${turn.requestedCount} 款，同步修改正文` : reasonTexts[reasonCode];
        reasons.push(`${tool}${reasonCode}（${reason ?? '不合法'}${id}）`);
        gate(tool ? 'acceptCalls' : 'renderSubmission', reasonCode, attempt, detail);
      };
      const result = await base.doGenerate(options);
      total = total ? combinedUsage(total, result.usage) : result.usage;
      call.abortSignal?.throwIfAborted();
      if (!['tool-calls', 'stop'].includes(result.finishReason.unified)) {
        gate('selectionModel', 'finish_reason', attempt, { finishReason: result.finishReason.unified });
        break;
      }
      const content: Content[] = result.content;
      const calls = content.filter(p => p.type === 'tool-call');
      const submit = calls.find(c => c.toolName === submitTool.name);
      const text = content.filter(p => p.type === 'text').map(p => p.text).join('');
      // 兼容未遵循输出协议的供应商，保留有效正文，单独记录缺失的结构化提交。
      if (!calls.length && !turn.queriedCatalog && !turn.failures
        && result.finishReason.unified === 'stop' && attempt === 0) {
        const answer = renderSubmission({ kind: 'answer', text }, turn);
        if (answer) {
          gate('selectionModel', 'plain_text_answer', attempt);
          return deliver(answer);
        }
      }
      // 同一次回复里既检索又提交时，先执行检索，忽略这次提交；模型下一步会基于新结果重新提交。
      if (!submitOnly) {
        const accepted = acceptCalls(turn, availableTools, calls.filter(c => c.toolName !== submitTool.name),
          detailIds, question, context, report);
        if (accepted.length) return finish({ calls: accepted });
      }
      if (submit && calls.length === 1 && !submit.providerExecuted) {
        let raw: unknown;
        try { raw = JSON.parse(submit.input); } catch { raw = null; }
        const reply = renderSubmission(raw, turn, report);
        if (reply) return deliver(reply);
      }
      // 盲区诊断：记录这轮模型实际输出了什么，避免"两轮空手"无法定位。
      console.warn(JSON.stringify({ source: 'catalog-selection', path: 'v2', requestId: context.requestId, attempt,
        finishReason: result.finishReason.unified, parts: content.map(p => p.type).join('+'),
        tools: calls.map(c => c.toolName).join(','), submitAlone: Boolean(submit && calls.length === 1 && !submit.providerExecuted) }));
      // 通过原生调用 ID 返回每条工具错误，模型自行决定是否需要其他查询。
      if (calls.length && rejectedInputs.length === calls.length) {
        prompt.push({ role: 'assistant', content: calls.map(({ toolCallId, toolName }, i) =>
          ({ type: 'tool-call' as const, toolCallId, toolName, input: rejectedInputs[i] })) },
        { role: 'tool', content: calls.map(({ toolCallId, toolName }, i) =>
          ({ type: 'tool-result' as const, toolCallId, toolName, output: { type: 'error-text' as const, value: reasons[i]! } })) });
        continue;
      }
      // 把可操作的纠错信息回给模型：哪些编号被拒、为什么、本轮已经有哪些核实的商品。
      const available = [...new Set([...turn.verified.values(), ...turn.candidates.values()])]
        .slice(0, Math.max(CATALOG_PAGE_SIZE, turn.requestedCount)).map(p => `${p.id} ${p.title}`).join('；');
      prompt.push({ role: 'system', content: `上次提交未通过：${reasons.join('、') || '未提交 submit_answer'}。`
        + (available ? `本轮已核实的商品：${available}。` : '本轮还没有核实到商品。')
        + (turn.plan ? `本轮检索条件：${JSON.stringify(turn.plan)}。` : '')
        + (submitOnly ? '查询已结束，仅重新提交 submit_answer。' : '可以直接引用上面的编号重新提交 submit_answer；信息不足时保留用户限定条件，按需查询。分析历史商品用 answer 回答，items 为空。')
        + '数值只能引用 metrics 指定的真实字段，不要编造。款数按用户原话判断。无匹配用 no_match，故障用 unavailable，普通问答用 answer。' });
    }
    gate('selectionModel', turn.failures ? 'tool_failure' : 'no_valid_submission', 2, { candidates: turn.candidates.size });
    await writer?.custom({ type: 'data-catalog', data: { version: 2, requestId: context.requestId,
      kind: 'invalid', products: [], suggestions: [] } });
    return finish({ text: '' });
  }
  return {
    ...base,
    async doGenerate(call) { return (await run(call)).generation; },
    async doStream(call) {
      const { answer, generation } = await run(call, true);
      return plannedStream(answer, generation);
    },
  };
}
