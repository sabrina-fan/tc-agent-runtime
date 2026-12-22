import { z } from 'zod';

// 仅网关上下文携带标识，模型的工具参数中不允许指定。无效标识不能进入 HTTP 头或日志。
export const CATALOG_CONTEXT = 'scrm.catalog';
const contextId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u).optional().catch(undefined);
export const CATALOG_PAGE_SIZE = 20;
export const catalogState = z.object({
  query: z.string().max(128),
  minPriceCents: z.number().int().nonnegative().max(2147483647).optional(),
  minCommissionCents: z.number().int().nonnegative().max(2147483647).optional(),
  maxCommissionCents: z.number().int().nonnegative().max(2147483647).optional(),
  minCommissionRate: z.number().min(0).max(100).multipleOf(0.01).optional(),
  maxCommissionRate: z.number().min(0).max(100).multipleOf(0.01).optional(),
  sortBy: z.enum(['priceAsc', 'priceDesc', 'rateAsc', 'rateDesc', 'commissionAsc', 'commissionDesc']).optional(),
  offset: z.number().int().nonnegative().optional(),
  maxPriceCents: z.number().int().nonnegative().max(2147483647).optional(),
  minSales30d: z.number().int().nonnegative().max(2147483647).optional(),
  maxSales30d: z.number().int().nonnegative().max(2147483647).optional(),
  sectionId: z.number().int().positive().optional(),
  salesOrder: z.enum(['asc', 'desc', 'random']).optional(),
  requestedCount: z.number().int().positive().optional(),
}).strict();
export const catalogContext = z.object({
  requestId: contextId, sessionId: contextId,
  maxCallsPerRequest: z.number().int().nonnegative().optional(),
  sessionRatePerSecond: z.number().int().positive().optional(),
  toolTimeoutMs: z.number().int().positive().optional(),
  incremental: z.boolean().optional(),
  state: catalogState.optional(),
  version: z.literal(2).optional(),
  pageRoutes: z.array(z.object({ key: z.string(), label: z.string() })).optional(),
  previous: z.array(z.object({ id: z.number().int().positive(), title: z.string().max(256) })).max(400).optional(),
});

export const searchInputSchema = z.object({
  intent: z.enum(['new', 'refine', 'replace', 'next']).optional().describe('新话题或重置 new，调整条件 refine，换款 replace，下一页 next'),
  clear: z.array(catalogState.keyof()).optional().describe('用户明确取消的条件字段'),
  includeIds: z.array(z.number().int().positive()).min(1).max(20).optional().describe('按用户指定或对话中的商品编号批量查询，query 填空字符串'),
  requestedCount: z.number().int().positive().optional().describe('本轮推荐总款数，跨品类合计，未指定为1，和检索条数分开'),
  replacePrevious: z.boolean().optional().describe('仅在换款时排除历史推荐'),
  query: z.string().trim().max(128).describe('只填指定品牌或品名，只有销量要求而不限品类时填空字符串'),
  minPriceCents: catalogState.shape.minPriceCents,
  minCommissionRate: catalogState.shape.minCommissionRate,
  maxCommissionRate: catalogState.shape.maxCommissionRate,
  minCommissionCents: catalogState.shape.minCommissionCents,
  maxCommissionCents: catalogState.shape.maxCommissionCents,
  sortBy: catalogState.shape.sortBy.describe('价格 price，佣金率 rate，每单预估佣金 commission。升序 Asc，降序 Desc，与 salesOrder 互斥'),
  offset: catalogState.shape.offset.describe('从零开始的跳过条数，续查可用 intent=next'),
  maxPriceCents: z.number().int().min(0).max(2147483647).optional().describe('用户明确要求的单价上限，单位分'),
  salesOrder: z.enum(['asc', 'desc', 'random']).optional().describe('销量升序、降序或随机抽样'),
  minSales30d: z.number().int().min(0).max(2147483647).optional().describe('近30天销量下限，按件，含边界'),
  maxSales30d: z.number().int().min(0).max(2147483647).optional().describe('近30天销量上限，按件，含边界'),
  sectionId: z.number().int().positive().optional().describe('可选分区 id（数字），来自 list_sections 的 section id'),
  limit: z.number().int().min(1).max(CATALOG_PAGE_SIZE).default(10).describe('返回条数，默认 10，最大 20'),
}).strict().refine(p => !(p.sortBy && p.salesOrder)
  && (p.minPriceCents ?? 0) <= (p.maxPriceCents ?? Infinity)
  && (p.minCommissionRate ?? 0) <= (p.maxCommissionRate ?? Infinity)
  && (p.minCommissionCents ?? 0) <= (p.maxCommissionCents ?? Infinity),
  '只能按一个指标排序，区间下限不能大于上限');

export const getProductInputSchema = z.object({
  id: z.number().int().positive().describe('本轮搜索命中、历史卡片引用或学员明确指定的商品编号，必须是正整数'),
}).strict();

export const listSectionsInputSchema = z.object({}).strict();

// 只用 MCP 的公开字段做判断。摘要用于挑选候选，只有同一轮、同一 ID 的详情可以授权出卡。
export const productSchema = z.object({
  id: z.number().int().positive(),
  title: z.string().trim().min(1),
  subtitle: z.string().nullish(),
  originalPriceCents: z.number().int().nonnegative().nullish(),
  coverImageUrl: z.string().nullish(),
  sellingPoints: z.array(z.string()).optional(),
  salePriceCents: z.number().int().nonnegative().nullish(),
  commissionRate: z.number().nonnegative().nullish(),
  estimatedCommissionCents: z.number().int().nonnegative().nullish(),
  sales30d: z.number().int().nonnegative().nullish(),
  sections: z.array(z.object({ id: z.number().int().positive(), name: z.string() })).optional(),
  status: z.literal(1).optional(),
  offline: z.literal(false).optional(),
  deletedAt: z.null().optional(),
});
export type Product = z.infer<typeof productSchema>;

export const searchResultSchema = z.object({
  sortBy: catalogState.shape.sortBy,
  items: z.array(productSchema).max(CATALOG_PAGE_SIZE),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  hasMore: z.boolean().optional(),
});
const sectionsSchema = z.object({
  sections: z.array(z.object({
    id: z.number().int().positive(), name: z.string().trim().min(1),
    description: z.string().nullish(), productCount: z.number().int().nonnegative(),
  })),
});

export const catalogSchemas = {
  search_products: { input: searchInputSchema, output: searchResultSchema },
  get_product: { input: getProductInputSchema, output: productSchema.extend({
    carousel: z.array(z.string()).optional(),
    detailImages: z.array(z.string()).optional(),
  }) },
  list_sections: { input: listSectionsInputSchema, output: sectionsSchema },
};
