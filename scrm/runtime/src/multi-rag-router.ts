import { z } from 'zod';
import { MultiRagError, multiRagRouteInputSchema, multiRagRouteOutputSchema } from './multi-rag-contract.js';
import type { ModelRouteInput, MultiRagDependencies, MultiRagErrorDetails } from './multi-rag-contract.js';

export { multiRagRouteInputSchema, multiRagRouteOutputSchema } from './multi-rag-contract.js';

/** HTTP 客户端由宿主另行提供；问题和近期消息只能作为数据，不可变更身份或授权范围。 */
export type RouteModelProvider = (input: ModelRouteInput, signal: AbortSignal,
  repair?: Pick<MultiRagErrorDetails, 'reason' | 'validationIssues'>) => Promise<unknown>;

export function parseModelRouterOutput(raw: unknown) {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); }
    catch { throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', { stage: 'route', reason: 'invalid_json' }); }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const normalized = { ...value } as Record<string, unknown>;
    // 未指定完整选源列表表示零召回；仅兼容合法单对象，不猜测或默认添加QA。
    if(normalized.supplements===undefined||normalized.supplements===null)normalized.supplements=[];
    else if(!Array.isArray(normalized.supplements)&&multiRagRouteOutputSchema.safeParse({needsKnowledge:true,supplements:[normalized.supplements]}).success)normalized.supplements=[normalized.supplements];
    for (const field of ['qaQuery', 'intentQueries', 'guideRequest', 'reason', 'reasonCodes'] as const) {
      const optional = normalized[field];
      if (optional === null
        || (field === 'qaQuery' && typeof optional === 'string' && optional.trim() === '')
        || (field === 'reason' && optional === '')
        || ((field === 'intentQueries' || field === 'reasonCodes') && Array.isArray(optional) && optional.length === 0)) {
        delete normalized[field];
      }
    }
    value = normalized;
  }
  const parsed = multiRagRouteOutputSchema.safeParse(value);
  if (!parsed.success) {
    const known=['needsKnowledge','supplements','qaQuery','intentQueries','guideRequest','reason','reasonCodes'];
    const validationIssues:NonNullable<MultiRagErrorDetails['validationIssues']>=parsed.error.issues.slice(0,8).map(issue=>{
      const field=(known.includes(String(issue.path[0]))?String(issue.path[0]):'response') as NonNullable<MultiRagErrorDetails['validationIssues']>[number]['field'];
      const safePath=field!=='response'&&issue.path.length<=3&&issue.path.slice(1).every(p=>typeof p==='number'&&p>=0&&p<100||p==='source'||p==='query'||field==='guideRequest'&&(p==='queries'||p==='only'));
      const path=safePath?issue.path.join('.'):field;
      let actualValue:unknown=value;
      if(safePath)for(const key of issue.path){actualValue=actualValue!==null&&typeof actualValue==='object'?Reflect.get(actualValue,key):undefined;}
      const actual=actualValue===null?'null':Array.isArray(actualValue)?'array':['string','boolean','number','undefined','object'].includes(typeof actualValue)?typeof actualValue:'unknown';
      const expected=issue.code==='invalid_type'&&['array','object','string','boolean','number'].includes(issue.expected)?issue.expected:'unknown';
      return {
        field,path,
        kind:issue.code==='invalid_type'?'type':issue.code==='too_big'||issue.code==='too_small'?'size':issue.code==='unrecognized_keys'?'unknown_field':issue.code==='custom'?'constraint':'value',
        ...(issue.code==='invalid_type'?{expected,actual}:{}),
      } as NonNullable<MultiRagErrorDetails['validationIssues']>[number];
    });
    const data=value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
    const items=data.supplements;
    let checkId:MultiRagErrorDetails['checkId'];
    if(!Array.isArray(items))checkId='ROUTE-001';
    else if(items.length>4)checkId='ROUTE-002';
    else if(items.some(item=>!item||typeof item!=='object'||!['business-qa','coach-cases','operation-guides','business-docs'].includes(item.source)))checkId='ROUTE-004';
    else if(items.some(item=>typeof item.query!=='string'||!item.query.trim()))checkId='ROUTE-005';
    else if(items.some(item=>item.query.length>4000))checkId='ROUTE-006';
    else if(new Set(items.map(item=>item.source)).size!==items.length)checkId='ROUTE-003';
    else if(data.needsKnowledge===false&&(items.length||data.qaQuery!==undefined||data.intentQueries!==undefined||data.guideRequest!==undefined))checkId='ROUTE-007';
    throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', { stage: 'route', reason: 'invalid_schema', validationIssues, ...(checkId?{checkId}:{}) });
  }
  return parsed.data;
}

/** 不做关键词判断、规则回退、来源优先级或虚构置信度。 */
export function createModelRouter(provider: RouteModelProvider): MultiRagDependencies['route'] {
  if (typeof provider !== 'function') throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', { stage: 'route', reason: 'unknown' });
  return async (raw, signal, repair) => {
    try {
      signal.throwIfAborted();
      const input = multiRagRouteInputSchema.parse(raw);
      const output = await provider(input, signal, repair);
      signal.throwIfAborted();
      return parseModelRouterOutput(output);
    } catch (error) {
      if (error instanceof MultiRagError) throw error;
      const timeout = signal.aborted && signal.reason instanceof Error && signal.reason.name === 'TimeoutError';
      throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', {
        stage: 'route', reason: signal.aborted ? timeout ? 'timeout' : 'aborted' : error instanceof z.ZodError ? 'invalid_schema' : 'unknown',
        retryable: timeout,
      });
    }
  };
}
