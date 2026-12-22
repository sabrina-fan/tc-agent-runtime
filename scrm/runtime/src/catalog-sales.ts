import { parseChineseNumber } from './catalog-price.js';

// 货盘销量按近 30 天的整数件数计。区间共用单位，例如 50～100 万。
export type SalesRange = { minSales30d?: number; maxSales30d?: number };

const scale: Record<string, number> = { '': 1, 千: 1000, 万: 10000, w: 10000, 亿: 100000000 };
const measure = /(?:近30天|近一个月)?(?:销售量|销量|月销|已售|售出|卖出)/u;
const quantity = /(\d+(?:\.\d+)?|[零一二两三四五六七八九十百千]+)([千万亿w]?)(?:件|单|份)?/u.source;
const interval = '(不少于|不低于|至少|达到|不超过|不高于|至多|超过|高于|大于|低于|小于|不足|>=|<=|>|<|≥|≤)?'
  + quantity + '(?:(?:~|至|到|—|–|-)' + quantity + ')?(以上|以下|以内|起)?';
const afterMetric = new RegExp(measure.source + '(?:在|为|是|要求|要)?' + interval, 'gu');
const beforeMetric = new RegExp('(?<![0-9.])' + interval + '(?:的)?' + measure.source, 'gu');

export function salesCriteria(question: string) {
  let range: SalesRange | undefined;
  const normalized = question.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  function consume(phrase: string, op: string, first: string, unit: string, second: string, endUnit: string, suffix: string) {
    if (!second && !op && !suffix) return phrase;
    const number = (text: string) => Number.isFinite(Number(text)) ? Number(text) : parseChineseNumber(text);
    const start = number(first) * scale[unit || endUnit || '']!;
    const end = second ? number(second) * scale[endUnit || unit]! : start;
    const lower = !!second || /^(?:不少于|不低于|至少|达到|超过|高于|大于|>=|>|≥)$/u.test(op) || /^(?:以上|起)$/u.test(suffix);
    const upper = !!second || !lower;
    range ??= {};
    if (lower) {
      const min = /^(?:超过|高于|大于|>)$/u.test(op) ? Math.floor(start) + 1 : Math.ceil(start);
      range.minSales30d = Math.max(range.minSales30d ?? 0, min);
    }
    if (upper) {
      const max = /^(?:低于|小于|不足|<)$/u.test(op) ? Math.ceil(end) - 1 : Math.floor(end);
      range.maxSales30d = Math.min(range.maxSales30d ?? Infinity, max);
    }
    return ' ';
  }
  // 连写上下界时第二个比较符与前一个共用销量字段。货币和百分比不继承。
  const joined = normalized.replace(new RegExp('(' + measure.source + '(?:在|为|是|要求|要)?' + interval
    + ')(?:且|并且|同时|,)(?=(?:不超过|不高于|至多|低于|小于|不足|<=|<|≤)' + quantity + '(?![0-9万千亿w元块%]))', 'gu'), '$1,销量');
  const rest = joined.replace(afterMetric, consume).replace(beforeMetric, consume);
  return { range, rest: range ? rest : question };
}

export function matchesSales(sales: number | null | undefined, range?: SalesRange) {
  if (range?.minSales30d == null && range?.maxSales30d == null) return true;
  return sales != null && sales >= (range.minSales30d ?? 0) && sales <= (range.maxSales30d ?? Infinity);
}
