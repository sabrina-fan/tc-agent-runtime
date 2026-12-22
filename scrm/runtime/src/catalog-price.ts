// 学员复述的预算可保留，商品编号、规格和销量天数不能被当成价格白名单。
const CN_DIGITS: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };

export function parseChineseNumber(text: string): number {
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of text) {
    if (char in CN_DIGITS) {
      digit = CN_DIGITS[char]!;
    } else if (char in CN_UNITS) {
      const unit = CN_UNITS[char]!;
      if (unit === 10000) {
        total = (total + section + digit) * 10000;
        section = 0;
      } else {
        section += (digit || 1) * unit;
      }
      digit = 0;
    }
  }
  return total + section + digit;
}

function amounts(question: string) {
  const text = question.normalize('NFKC').replace(/\s+/gu, '');
  const money = /(?<prefix>预算(?:上限)?(?:是|为)?|不超过|最多花|至多|低于|不到|[¥￥])?(?<units>\d+(?:\.\d{1,2})?|[零一二两三四五六七八九十百千万]+)(?<currency>元|块钱?)?(?<fraction>(?<=元|块)(?:\d{1,2}|[零一二两三四五六七八九])(?![个件款只袋盒条片包克斤]))?(?<range>以内|之内|内|以下|左右|上下|以上)?/gu;
  return Array.from(text.matchAll(money)).flatMap(match => {
    const { prefix, units, currency, fraction, range } = match.groups!;
    if (!currency && !prefix && !range) return [];
    if (!currency && /^(?:天|件|个|款|只|克|斤|毫升|公斤|kg|g|ml|条|号|包|%)/iu.test(text.slice(match.index + match[0].length))) return [];
    const numeric = Number(units);
    const yuan = Number.isFinite(numeric) ? numeric : parseChineseNumber(units!);
    const jiao = fraction ? CN_DIGITS[fraction] : undefined;
    const cents = Math.round(yuan * 100) + (jiao === undefined ? Number((fraction ?? '').padEnd(2, '0')) : jiao * 10);
    return [{ cents, prefix, range, currency }];
  });
}

export function learnerPriceNumbers(question: string): Set<number> {
  return new Set(amounts(question).map(item => item.cents / 100));
}

/**
 * 价格闸门检测：回答里的价格数字只有「学员本轮没说过的」才算泄漏。
 * 学员问「50 元以内推荐狗玩具」时复述「50 元」必须放行，货盘数据里的价格仍照常命中。
 * extraAllowed 放行商品真实字段值：模型复述已核实的售价属于引用，不是编造。
 */
export function hasForeignPrice(answer: string, question: string, extraAllowed?: Iterable<number>): boolean {
  const allowed = learnerPriceNumbers(question);
  for (const value of extraAllowed ?? []) {
    if (Number.isFinite(value)) allowed.add(value);
  }
  for (const { cents, currency, prefix } of amounts(answer)) {
    if ((currency || prefix === '¥') && !allowed.has(cents / 100)) return true;
  }
  // 隐去货币单位的两位小数也可能是标价，重量和容量除外。
  const decimals = /\d+\.\d{2}(?!\d|\s*(?:kg|g|斤|克|ml|l|升))/giu;
  return Array.from(answer.normalize('NFKC').matchAll(decimals)).some(m => !allowed.has(Number(m[0])));
}

/** 按分比较单价。“低于”不含边界，“以内”含边界。 */
export function budgetCeiling(question: string): number | undefined {
  const limit = amounts(question).find(({ prefix, range }) =>
    range !== '以上' && range !== '左右' && range !== '上下' && Boolean(prefix || range));
  if (!limit) return;
  return limit.cents - (limit.prefix === '低于' || limit.prefix === '不到' ? 1 : 0);
}
