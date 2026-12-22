import type { z } from 'zod';
import { CATALOG_PAGE_SIZE, catalogState, type searchInputSchema } from './catalog-contract.js';

type Search = z.infer<typeof searchInputSchema>;
type State = z.infer<typeof catalogState>;
export function stateOf(input: Search): State {
  return catalogState.strip().parse(input);
}

export function compileSearch(input: Search, state?: State): Search {
  // 按编号核对是独立查询，不继承浏览时的筛选、翻页和换款状态。
  if (input.includeIds) return { ...stateOf(input), includeIds: input.includeIds, limit: Math.max(input.limit, input.includeIds.length) };
  // 会话中的 offset 指向下一页，翻页不接受模型改写已有的筛选条件。
  if (input.intent === 'next' && state) {
    return { ...state, limit: input.limit, requestedCount: input.requestedCount ?? state.requestedCount };
  }
  const replace = input.intent === 'replace' || (!input.intent && input.replacePrevious === true);
  // 只变更排序且没有切换检索对象时，保留原范围。复合问题的不同品类分别计算。
  const sameSubject = state && (!input.query || input.query === state.query);
  const inherit = state && (replace || input.intent === 'refine' || (!input.intent && sameSubject));
  const changes = stateOf(input);
  const next = inherit
    ? replace ? { ...state, requestedCount: input.requestedCount }
      : { ...state, ...changes, query: input.query || state.query }
    : changes;
  if (inherit) {
    delete next.offset;
    if (!replace && input.sortBy) delete next.salesOrder;
    if (!replace && input.salesOrder) delete next.sortBy;
    for (const key of replace ? [] : input.clear ?? []) {
      if (key === 'query') next.query = '';
      else delete next[key];
    }
  }
  return { ...next, ...(replace ? { replacePrevious: true } : {}),
    limit: Math.min(CATALOG_PAGE_SIZE, Math.max(input.limit, next.requestedCount ?? 1)) };
}
