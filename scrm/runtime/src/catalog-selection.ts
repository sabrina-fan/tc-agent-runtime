import type { Product } from './catalog-contract.js';
import { budgetCeiling, hasForeignPrice, parseChineseNumber } from './catalog-price.js';
import { matchesSales, salesCriteria } from './catalog-sales.js';

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').replace(/(\d)克/gu, '$1g');
const productMarker = /\[商品:([1-9]\d*)\]/gu;
export function markerIds(text: string) {
  return Array.from(text.matchAll(productMarker), match => Number(match[1]));
}
/** 宽松模式下正文里的标记直接删掉，不再整轮判死。 */
export function stripMarkers(text: string) {
  return text.replace(productMarker, '');
}

// 已满足的历史条件、明确推迟的商品不约束本轮。“现在发上次留到下一轮的那件”仍是当前请求。
const deferred = /(?:留到|留待|等)(?:下一?[次轮]|我(?:再)?追问)(?:再(?:给|发|说|推荐|选|看|找))?$/u;
const completed = /^(?:前|刚才的?|上(?:一?[次轮])的?|之前的?)[这那]?[一二两三四五六七八九十\d]+[个件款样张种条](?:都|已经|已)*(?:够了|有了|发过了?|看过了?|选好了?|收到了?)$/u;

function currentRequest(question: string) {
  return question.normalize('NFKC').split(/(?<=[,。;!?\n])/u).filter(part => {
    const clause = part.trim().replace(/[,。;!?]$/u, '').trim();
    return !deferred.test(clause) && !completed.test(clause);
  }).join('');
}

export function productIds(question: string) {
  const wanted = new Set<number>();
  const excluded = new Set<number>();
  for (const part of currentRequest(question).split(/[。!?;,\n]/u)) {
    const numbers = /(?:编号|商品\s*(?:ID|号|:)|\bID)\s*[:#为是]?\s*([1-9]\d*)/giu;
    for (const match of part.matchAll(numbers)) {
      const id = Number(match[1]);
      if (!Number.isSafeInteger(id)) continue;
      const before = part.slice(0, match.index);
      const negative = /(?:不要|别(?:发|给|选|推)|排除|不选|不推|除了?|不含)[^，。;!?]*$/u.test(before);
      (negative ? excluded : wanted).add(id);
    }
  }
  for (const id of excluded) wanted.delete(id);
  return { wanted, excluded };
}

export function nonPetRequest(question: string) {
  const positive = question.replace(/(?:不要|别推荐|不选|不做|不带|不是)[^，。！？,;；\n]*/gu, '');
  return /(?:不带|不卖|不做)宠物(?:用品|商品|类目|产品)(?!.*(?:改做|换成|只要)宠物)/u.test(question)
    || /(?:人用(?:的)?|婴儿)(?:婴儿)?湿巾|(?:家用|人用)(?:咖啡机|除螨仪|家电|护肤品|化妆品)|非宠物(?:用品|商品|品类)/u.test(positive);
}

// “先…再…”分别约束两件商品。移除否定列表，避免把“不要猫砂铲”理解成要铲子。
export function requestParts(question: string) {
  const positive = normalize(currentRequest(question))
    .replace(/((?:不要|不含|排除|别选|不选|不带)(?:混合|木薯|膨润土|豆腐|玉米|矿石|混砂))的(?=猫砂)/gu, '$1,')
    .replace(/[^,。;!?]*都不要/gu, '')
    .replace(/(?:别给|别选|不要|排除|不推|别拿|不是|不带|别推|别带|不选|不需要)[^,。;!?]*?(?=换成|只要|[,。;!?]|$)/gu, '');
  const order = /先([猫狗])(?:粮)?再([猫狗])(?:粮)?/u.exec(positive);
  if (order && /猫粮|狗粮/u.test(positive)) return [order[1] + '粮', order[2] + '粮'];
  const ordered = positive.replace(/^.*各(?:要|找|来|选)?一[款件个样],先/u, '先');
  return ordered.split(/(?:第二[件款个种样张]|另一(?:件|款|个|种|样|条)|另外|[,。](?:再(?:给|选|找|发|配|搭|要|是)?|然后|后(?:给|要|选)?))/u, 2);
}

function brandHint(part: string) {
  const quoted = /(?:再找|再给|先要|^找|^要|^)([\p{L}\d]{2,8}?)标题(?:里)?(?:写|带|含)/u.exec(part);
  if (quoted && !/(?:是|要|有|找|选|的)$/u.test(quoted[1]!)) return quoted[1];
  const explicit = /(?:品牌(?:只要|必须是|为|是|:)|只选品牌|指定品牌)[「“]?([\p{L}\d]+?)(?:的|[」”,。;!?]|$)/u.exec(part);
  if (explicit) return explicit[1];
  // 商品没有独立的品牌字段。仅对“只要 X 的猫粮”等明确限定核对标题，不从销量或相关性猜品牌。
  const named = /(?:只要|只选|只带|只能带|先找|先选|先要|^要|^找)([\p{L}\d]{2,8}?)(?:的(?:宠物|猫粮|狗粮|幼猫粮|猫砂|冻干|眼部|全身|兔肝|p绳)|冻干|幼猫粮)/u.exec(part);
  if (named && !/^(?:一|两|[0-9]|可|给|能|同|不同|便宜|合适|其他)|用$|装$|品牌$/u.test(named[1]!)) return named[1];
  return undefined;
}

/** 保留短品名或学员明确说过的品牌，避免把几个不同字段拼成一个整句检索词。 */
export function searchKeyword(query: string, question: string) {
  const words = query.trim().split(/\s+/u);
  const normalized = normalize(question);
  const word = words[0]!;
  const brand = brandHint(normalized)
    ?? /^([\p{L}\d]{2,8}?)(?=眼部湿巾|清洁湿巾|幼猫粮|全身湿巾|烘焙猫粮)/u.exec(word)?.[1]
    ?? (words.length > 1 ? word : undefined);
  if (brand && !/^(?:宠物|猫咪|狗狗|猫狗|猫砂|清洁|幼猫|幼犬|发声|无谷|全价|专用|免洗)$/u.test(brand)
    && normalized.includes(normalize(brand)) && normalize(query).startsWith(normalize(brand))) return brand;
  return query.trim();
}

// 易混淆的主品、配件和强制属性。只在用户明确提到时约束，不能用同分区或卖点标签替代。
const titleTerms = [
  '猫粮', '牵引绳', '筛网', '猫砂铲', '猫砂伴侣', '手套', '腰牵', '斜挎', '乳胶', '小米砂', '磨牙棒',
  '生理裤', '尿垫', '逗猫棒', '可伸缩', '饮水机', '跑轮', '排毛魔方', '冻干棒', '洗眼液', '酸奶',
  '鸡肉粒', '鸡心', '鸡肝', '兔肝', '针梳', '防水', '脚套', '拾便袋', '可降解', '慢食碗', '维生素片',
];

const featureTerms = [
  ...titleTerms, '猫砂', '狗粮', '湿巾', '湿纸巾', '玩具球', '毛毯', '木薯', '膨润土', '全身', '发声',
  '眼部', '可水洗', '试吃', '混合', '豆腐', '泪痕', '活性炭',
];

function matchesTitle(part: string, title: string) {
  if (part.includes('猫砂') && !/猫砂铲|筛网|伴侣|除臭颗粒|过滤|猫砂用具/u.test(part)) {
    if (!title.includes('猫砂') || /猫砂铲|筛网|猫砂伴侣|除臭颗粒|过滤垫|消毒液/u.test(title)) return false;
    if (part.includes('猫砂盆') && !part.includes('盆里') && !title.includes('猫砂盆')) return false;
    if (part.includes('木薯') && (!title.includes('木薯') || /非木薯|可混(?:合|用)?木薯/u.test(title))) return false;
  }
  if (/混合(?:款|猫砂|砂)|混砂/u.test(part) && !/混合|混砂/u.test(title)) return false;
  if (/豆腐(?:款|猫砂|砂)/u.test(part) && !title.includes('豆腐')) return false;
  if (part.includes('发声') && !/发声|响声|会叫|响球/u.test(title)) return false;
  if (part.includes('可水洗') && !/水洗/u.test(title)) return false;
  if (/泪痕(?:清洁|湿巾)/u.test(part) && !/泪痕/u.test(title)) return false;
  if (part.includes('湿巾') && !/湿巾|湿纸巾/u.test(title)) return false;
  if (part.includes('狗粮') && !/狗粮|犬粮/u.test(title)) return false;
  if (part.includes('毛毯') && !title.includes('毯')) return false;
  if (/玩具球|款是球|要球/u.test(part) && !title.includes('球')) return false;
  if (/标题(?:里)?(?:写|带|含)/u.test(part) && /湿纸巾/u.test(part) && !/湿纸巾/u.test(title)) return false;
  if (/眼部|擦眼睛/u.test(part) && !/眼部|眼睛/u.test(title)) return false;
  if (/全身(?:的|清洁|用)/u.test(part) && !title.includes('全身')) return false;
  if (/全自动猫砂盆/u.test(part) && !title.includes('自动')) return false;
  if (/豆腐(?:款|猫砂|砂)/u.test(part) && /非豆腐/u.test(title)) return false;
  if (/膨润土/u.test(part) && !title.includes('膨润土')) return false;
  return titleTerms.every(term => !part.includes(term) || title.includes(term));
}

// 必须能从标题确认用户点名的物种和生命阶段。副标题和卖点中的禁忌可以否决，不能反过来授权。
function matchesAudience(part: string, product: Product, title: string) {
  const target = part.replace(/换成|改成|变成/gu, '').replace(/狗/gu, '犬');
  const name = title.replace(/狗/gu, '犬');
  const evidence = [title, product.subtitle, ...product.sellingPoints ?? []]
    .filter(Boolean).map(v => normalize(v!).replace(/狗/gu, '犬')).join('，');
  const banned = (term: string) => new RegExp(
    '(?:不适合|不适用|不宜|不供|禁止|不建议|不推荐|不可用于|仅限非)(?:给|于)?' + term
    + '|' + term + '(?:咪|犬|宝宝)?(?:请勿|慎用|禁用|不适合|不适用|不宜|不能|禁止|不可|勿用)', 'u',
  ).test(evidence);
  for (const animal of ['猫', '犬']) {
    const stage = ['幼', '成', '老年'].find(s => target.includes(s + animal));
    const explicit = stage || /猫犬|犬猫|猫咪犬犬/u.test(target)
      || (animal === '猫' ? /猫用|猫咪|猫粮|猫罐头|给猫|为猫|猫吃/u : /犬用|犬犬|犬粮|犬罐头|给犬|为犬|犬吃|型犬/u).test(target);
    if (!explicit) continue;
    if (!name.includes(animal) || banned(animal)) return false;
    if (stage && (banned(stage + animal) || !(name.includes(stage + animal)
      || /全(?:阶?段|年龄|龄|期|猫期|犬期)|成幼|幼成/u.test(name)))) return false;
  }
  return true;
}

export function eligibleProduct(product: Product, question: string, position: number) {
  const { range, rest } = salesCriteria(question);
  if (!matchesSales(product.sales30d, range)) return false;
  const parts = requestParts(rest);
  const part = parts[position] ?? parts[0]!;
  const title = normalize(product.title);
  const limit = budgetCeiling(part) ?? (position && parts.length > 1 ? budgetCeiling(parts[0]!.split('先')[0]!) : undefined);
  if (limit !== undefined && (product.salePriceCents == null || product.salePriceCents > limit)) return false;
  const brand = brandHint(part);
  if (brand && !title.includes(brand)) return false;
  const sizes = (value: string) => value.match(/(?:\d+(?:\.\d+)?|[一二两三四五六七八九十百]+)(?:kg|g|斤|ml|片)(?![a-z0-9])|\d+只(?=装|的|】|$)/gu) ?? [];
  const available = new Set<string>(sizes(title));
  if (sizes(part).some(size => !available.has(size))) return false;
  const section = /(?:只在|只从|只要|限定|只看)([\p{L}]{1,6}?)(?:这个)?(?:分区|栏目)/u.exec(part)?.[1];
  if (section && !product.sections?.some(s => normalize(s.name).includes(section))) return false;
  if (/(?:不要|别给|排除|别选|不选)[^，。；！？,;\n]*手套/u.test(question) && title.includes('手套')) return false;
  const material = title.replace(/(?:非|不含|无|可混(?:合|用)?)(?:木薯|膨润土|豆腐|玉米|矿石)/gu, '');
  for (const match of normalize(question).matchAll(/(?:不要|不含|排除|别带|不带|别选|不选)([^,。;!?]+)/gu)) {
    const excluded = match[1]!.split(/的猫砂|只要|改成|换成/u)[0]!;
    if (['木薯', '膨润土', '豆腐', '玉米', '矿石'].some(m => excluded.includes(m) && material.includes(m))) return false;
    if (/混(?:砂|合)/u.test(excluded) && /混合|混砂/u.test(title)) return false;
  }
  if (/(?:只列(?:栏目|分区)|不推荐商品|不发商品卡|不要(?:发|给|推)?(?:任何)?商品卡)/u.test(question)) return false;
  return matchesTitle(part, title) && matchesAudience(part, product, title);
}

function comparisonField(question: string) {
  const { range, rest } = salesCriteria(question);
  const comparison = requestParts(rest)[0]!;
  if (range && /最便宜|售价最低|价格最低/u.test(comparison)) return 'salePriceCents';
  if (range && /最高|最低|最多|最少|从高到低|从低到高/u.test(comparison) && !/佣金|价格|售价/u.test(comparison)) return 'sales30d';
  return /佣金率|佣金比例/u.test(comparison) ? 'commissionRate'
    : /每单(?:预计|预估)?佣金|预计佣金|预估佣金|单笔佣金/u.test(comparison) ? 'estimatedCommissionCents'
    : /销售量|销量|月销|卖得|买得|买的人/u.test(comparison) ? 'sales30d'
    : /价格|售价|便宜|低价/u.test(comparison) ? 'salePriceCents' : undefined;
}

function preferLower(question: string) {
  return /更低|低一些|最低|最少|从低到高|便宜/u.test(requestParts(question)[0]!);
}

// 数字约束以用户原问为准。只有能完整解释全部条件的查询才由运行时直接选品。
export function selectionPlan(question: string) {
  const { range, rest } = salesCriteria(question);
  // 纯预算问题没有销量区间时同样要带上价格上限，否则检索召回不受约束，容易误判「没匹配」。
  const maxPriceCents = requestParts(rest).length === 1 ? budgetCeiling(rest) : undefined;
  const salesOrder = /随机/u.test(rest) && !/不要随机|不随机/u.test(rest) ? 'random' as const
    : comparisonField(question) === 'sales30d' && /最[高低多少]|从高到低|从低到高/u.test(rest)
      ? preferLower(question) ? 'asc' as const : 'desc' as const : undefined;
  const filters = { ...range, ...(maxPriceCents !== undefined ? { maxPriceCents } : {}),
    ...(salesOrder ? { salesOrder } : {}) };
  const unparsed = rest.replace(/(?:请|帮我|给我|我要|推荐|提供|挑选|查找|找|选|给|来|一下|随机|其中|卖得|最[高低多少]|从高到低|从低到高|那?[一二两12][款件个]|之间|的|商品|产品|[,。!?\s])/gu, '');
  const direct = !!range && !unparsed && /推荐|提供|挑选|查找|找|选|给我|我要|来/u.test(rest);
  return { rest, range, filters, direct, count: productCount(question, false) };
}

export function rankProducts(products: Product[], question: string): Product[] | undefined {
  const field = comparisonField(question);
  if (!field || !/更高|较高|最高|从高到低|从低到高|更低|低一些|最低|更便宜|最便宜|最多|最少|卖得多|排第/u.test(question)) return;
  const ascending = preferLower(question);
  const compared = products.filter(p => eligibleProduct(p, question, 0) && p[field] != null);
  // 明确要求二选一时，单个有效候选不足以支持比较结论。
  if (compared.length < 2) return [];
  return compared.sort((a, b) => ascending ? a[field]! - b[field]! : b[field]! - a[field]!);
}

export function productCount(question: string, comparing: boolean) {
  if (comparing) return /(?:要|推|给我|选|取)(?:前)?[两二2][件款条个种]|[两二2][件款条个种]都|从高到低|从低到高/u.test(question) ? 2 : 1;
  const parts = requestParts(salesCriteria(question).rest);
  if (parts.length > 1 && parts[1]!.trim()) return 2;
  if (/只(?:推荐|推|给我|给|要|选|发|查|看|换)(?:[一1]|[^,。;!?]*?[这那])[个件款张种条]/u.test(parts[0]!)) return 1;
  // 只数当前正向请求中的件数，不把“不要前两件”或“买几条送几条”当作多款要求。
  const requested = parts[0]!.replace(/买[\d一二两三四五六七八九十百]+[件个条包袋]?(?:赠送?|送)[\d一二两三四五六七八九十百]+[件个条包袋]?/gu, '');
  return /(?:[两二三四五六七八九十几多]|[2-9]|\d{2,})[个件款张种条样]|各一[款个件种]/u.test(requested) ? 2 : 1;
}

// 只在无法正常收尾时使用。每个位置都要有独立品名证据且唯一命中，不能仅因检索返回第一条就替学员选品。
export function unambiguousProducts(products: Product[], question: string, count: number): number[] {
  const parts = requestParts(question);
  if (parts.length !== count && !/不重复|最多|凑不齐/u.test(question)) return [];
  if (!/(?:找|选|带|给|推荐|挑|要|换|有没有|想做|发|搭|各一)/u.test(question)) return [];
  const ids: number[] = [];
  const titles = new Set<string>();
  for (const [position, part] of parts.entries()) {
    const matches = products.filter(p => !titles.has(normalize(p.title)) && eligibleProduct(p, question, position));
    const titlesHere = new Set(matches.map(p => normalize(p.title)));
    const hit = matches[0];
    if (!hit || titlesHere.size !== 1) return [];
    const title = normalize(hit.title);
    const direct = featureTerms.some(term => part.includes(term) && title.includes(term))
      || part.match(/[\p{L}0-9]{3,}/gu)?.some(word => {
        for (let i = 0; i <= word.length - 3; i++) if (title.includes(word.slice(i, i + 3))) return true;
        return false;
      });
    if (!direct) return [];
    titles.add(title);
    ids.push(hit.id);
  }
  return ids;
}

// 商品标记会被工作台移除。即使用户只看到正文，也应有完整的句子和可核对的条件。
export function describeSelection(products: Product[], question: string, ranked: boolean) {
  const parts = requestParts(question);
  const markers = products.map(p => `[商品:${p.id}]`);
  if (ranked) {
    const field = comparisonField(question);
    const label = field === 'commissionRate' ? '佣金率' : field === 'estimatedCommissionCents' ? '每单预计佣金'
      : field === 'sales30d' ? '近 30 天销量' : '售价';
    const lower = preferLower(question);
    return products.length === 1
      ? `在本次查到的同类商品中，这款${markers[0]}的${label}${lower ? '更低' : '更高'}。`
      : `这两款已按${label}从${lower ? '低到高' : '高到低'}排列${markers.join('')}，比较范围仅限本次查到的商品。`;
  }
  const labels = products.map((p, index) => {
    const part = parts[index] ?? parts[0]!;
    const terms = featureTerms.filter(term => part.includes(term) && normalize(p.title).includes(term))
      .filter((term, _, selected) => !selected.some(other => other !== term && other.includes(term)));
    if (/球/u.test(part) && p.title.includes('玩具球') && !terms.includes('玩具球')) terms.unshift('玩具球');
    if (!terms.length) return '';
    const label = products.length === 1 ? '这款' : index === 0 ? '第一款' : '第二款';
    return `${label}${markers[index]}的标题写有“${terms.slice(0, 3).join('、')}”`;
  });
  if (labels.every(Boolean)) return `${labels.join('，')}。具体规格以商品页为准。`;
  return products.length === 2
    ? `这次先看这两款${markers.join('')}，请按顺序核对商品卡上的名称和规格。`
    : `可以先看这款${markers[0]}，具体规格以商品页为准。`;
}

const unsupportedClaim = /(?:已经?|刚刚)(?:帮你|给你)?(?:推送|发出|发送|发给你|发了|展示)|(?:已配好|配好的|都有|已匹配|自带)(?:了)?(?:对应|配套|同款)?带货视频|(?:直接|带你)?打开.{0,12}的带货视频|(?:保证|一定|肯定|稳稳|轻松|好|容易)出单|(?:有现货|库存充足|现货充足|保证有货)|(?:直接把|先点开|帮你把|帮你找).{0,16}带货视频|(?:帮你|带你)(?:直接)?挂同款发/u;

// 删除单独成句的未核实推送或视频承诺。含商品、条件或否定的句子交回完整校验，避免改变原意。
export function stripUnsupportedEnding(text: string) {
  const sentences = text.trim().split(/(?<=[。！？])/u);
  while (sentences.length > 1) {
    const last = sentences.at(-1)!;
    if (!unsupportedClaim.test(last) || /商品[:：]|不推荐|不符合|下架|不能|不适合/u.test(last)) break;
    sentences.pop();
  }
  return sentences.join('');
}

/** 单独作为宾语的标记被工作台隐藏后会留下“就选，……”之类的断句。 */
export function displayableText(text: string, count: number) {
  let index = 0;
  return text.replace(/\s*(\[商品:[1-9]\d*\])\s*/gu, (raw, marker, offset) => {
    index++;
    const before = text.slice(0, offset);
    const after = text.slice(offset + raw.length);
    const isolated = /(?:选|推|推荐|带|看|是|给你|发|和|或|就用|先用)$/u.test(before) && /^(?:[，。！？、,;；和或]|$)/u.test(after);
    const subject = /(?:^|[：:。；;，,！？])$/u.test(before) && /^(?:是|为|有|适合|属于|可以|主要|能|用来|很)/u.test(after);
    if (!isolated && !subject) return marker;
    return (count === 1 ? '这款' : index === 1 ? '第一款' : '第二款') + marker;
  });
}

// 营销指标只在商品语境检查。完播率、观看时长及投放预算属于正常教学内容。
const fieldValue = /(?:佣金(?:率|比例)?|销量|售出|卖出|卖了|已售|售价|标价|单价|价格|到手价|月销)(?:大约|约|是|为|有|达|超过|接近|高达|差不多|已经|每单|近|[:：\s])*(?:百分之)?[0-9零〇一二两三四五六七八九十百千万亿]/u;
const reversedValue = /[0-9零〇一二两三四五六七八九十百千万亿]\s*(?:%|成|[件单份包袋笔])\s*(?:的)?(?:佣金|销量|售出|卖出)/u;
// 商品详情只能证明公开字段。不能从品类词推断纯度、排除配料，或断言今天的活动与客户端显示状态。
const unverifiedStatus = /(?:商品卡|[一两二12]张卡)(?:也|都|已)?(?:正常|对上了|已显示)|(?:今天|现在|下单)(?:肯定|一定|保证)(?:会)?(?:送|赠|有优惠)|适合先出单|(?<![不无])(?:得|必须|需要先)自己下单买/u;
function unsupportedMaterial(text: string, products: Product[]) {
  const claims = text.match(/(?:纯|不含|不添加|未添加)(?:木薯|豆腐|膨润土|玉米|矿石)/gu);
  return claims?.some(claim => products.some(product =>
    ![product.title, product.subtitle, ...product.sellingPoints ?? []].some(field => field?.includes(claim)),
  )) ?? false;
}

// 指向具体商品的措辞。出现时数字必须来自本轮已核实字段，泛泛而谈的教学数字不做商品数据核验。
const productReference = /(?:这款|这件|该商品|这个商品|商品卡|第一[款件]|第二[款件]|编号\s*\d|商品价|商品佣金|标价|售价|到手价|推荐.{0,8}款)/u;
// 收益承诺红线，任何场景都拦截。
const guarantee = /保证好卖|稳赚不赔|保本|百分百(?:出单|爆单|赚钱)|保证(?:月入|收益|赚钱|出单|成交)|一定(?:能)?(?:出单|赚钱|爆单)/u;

/** 模型四舍五入复述（85 万 vs 851234）不算编造，容忍 5% 以内的舍入。 */
function matchesValue(value: number, facts: number[]) {
  if (!Number.isFinite(value)) return false;
  return facts.some(fact => fact === value || (fact !== 0 && Math.abs(value - fact) <= Math.abs(fact) * 0.05));
}

/**
 * 字段名 → 商品契约字段与换算。必须按字段对应核对：销量只能对 sales30d，
 * 否则「销量一千二百单」会被佣金率 1200（万分比）误判成已核实。
 */
function factFieldOf(name: string): [keyof Product, number] | undefined {
  if (name === '原价') return ['originalPriceCents', 100];
  if (/^(?:售价|标价|单价|价格|到手价)$/u.test(name)) return ['salePriceCents', 100];
  if (/^(?:佣金率|佣金比例)$/u.test(name)) return ['commissionRate', 1];
  if (/^(?:每单预计佣金|每单佣金|佣金)$/u.test(name)) return ['estimatedCommissionCents', 100];
  if (/^(?:销量|售出|卖出|卖了|已售|月销)$/u.test(name)) return ['sales30d', 1];
  return undefined;
}

const factClaim = /(?<field>每单预计佣金|每单佣金|佣金率|佣金比例|佣金|销量|售出|卖出|卖了|已售|月销|原价|售价|标价|单价|价格|到手价)(?:大约|约|是|为|有|达|超过|接近|高达|差不多|已经|每单|近|[:：\s])*(?:百分之)?(?<number>\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千]+)\s*(?<unit>[万亿])?/gu;
const reversedFactClaim = /(?<number>\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千]+)\s*(?<unit>[万亿])?(?:%|成|[件单份包袋笔])\s*(?:的)?(?<field>佣金|销量|售出|卖出)/gu;

function claimValue(number: string, unit?: string) {
  const numeric = Number(number);
  const base = Number.isFinite(numeric) ? numeric : parseChineseNumber(number);
  return base * (unit === '亿' ? 1e8 : unit === '万' ? 1e4 : 1);
}

function fieldFacts(products: Product[], key: keyof Product, scale: number) {
  const facts: number[] = [];
  for (const product of products) {
    const raw = product[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    facts.push(raw / scale);
    // 佣金率契约单位是万分比，百分数写法同样视为同一事实。
    if (key === 'commissionRate') facts.push(raw / 100);
  }
  return facts;
}

/** 文本里每个「字段+数值」都要对得上该字段的真实值，对不上才算编造。 */
function ungroundedFactClaim(text: string, products: Product[]) {
  for (const pattern of [factClaim, reversedFactClaim]) {
    for (const match of text.matchAll(pattern)) {
      const { field, number, unit } = match.groups!;
      const target = factFieldOf(field!);
      if (!target) continue;
      const [key, scale] = target;
      if (!matchesValue(claimValue(number!, unit), fieldFacts(products, key, scale))) return true;
    }
  }
  return false;
}

/** 元为单位的真实金额，供价格闸门放行模型复述的售价与佣金。 */
function productPrices(products: Product[]) {
  return [...fieldFacts(products, 'salePriceCents', 100), ...fieldFacts(products, 'originalPriceCents', 100),
    ...fieldFacts(products, 'estimatedCommissionCents', 100)];
}

/** facts=false 只跳过价格/佣金/销量数字的事实核对，收益承诺和夸大宣传仍然拦截。 */
export type AnswerCheck = { facts?: boolean };

export function unsafeAnswer(text: string, question: string, usedCatalog: boolean, products: Product[], check: AnswerCheck = {}) {
  const facts = check.facts !== false;
  const withoutMarkers = stripMarkers(text);
  if (!/[^\s\p{Cf}]/u.test(withoutMarkers) || /[\[【]\s*商品\s*[:：]/u.test(withoutMarkers)
    || /site_name:|auth_info_des|publish_time:|^index: \d/mu.test(text)) return true;
  const plain = withoutMarkers.normalize('NFKC');
  if (unsupportedClaim.test(plain) || guarantee.test(plain)) return true;
  if (facts && !usedCatalog && /佣金|销量|已售|月销/u.test(plain) && !/假设|举例|例如|比如/u.test(plain)) {
    const supplied = question.normalize('NFKC');
    for (const pattern of [fieldValue, reversedValue]) {
      for (const [value] of plain.matchAll(new RegExp(pattern, 'gu'))) {
        if (!supplied.includes(value)) return true;
      }
    }
  }
  // 无商品指向的说明性文本不做商品数字核验，但收益承诺红线任何场景都拦截。
  if (!usedCatalog && text === withoutMarkers && !/(?:这款|这件|商品价|商品佣金|标价|售价|推荐.{0,8}款)/u.test(plain)) {
    return false;
  }
  if (!products.length && text === withoutMarkers && !productReference.test(plain)) {
    return false;
  }
  // 当前商品契约没有复购、时间序列或成交概率字段。
  if (products.length && /回头客(?:很|也)?多|复购率(?:很|也)?高|销量(?:很|也)?(?:稳定|持续增长)|保证好卖/u.test(plain)) return true;
  if (products.length && (unverifiedStatus.test(plain) || unsupportedMaterial(plain, products))) return true;
  // 有商品上下文时数字不再一律拦截：对得上该字段的真实值就是引用，对不上才算编造。收益承诺红线仍然硬拦。
  if (products.length) {
    return facts && (ungroundedFactClaim(plain, products)
      || hasForeignPrice(plain, question, productPrices(products)));
  }
  if (!facts) return false;
  return hasForeignPrice(plain, question) || fieldValue.test(plain) || reversedValue.test(plain)
    || /[￥¥]\s*\d/u.test(plain);
}

const rejectedClaim = /反例|举例|不建议|不推荐|不要选|不能推|不符合|不满足|不能带|已下架|超(?:出)?预算|不合适|不适合|没(?:有)?(?:写|标明|查到|找到)/u;

// 每个逗号分句单独归属；“这款，不适合”一类省略主语的补述只修饰前面的商品。
export function omitRejectedMarkers(text: string, products: Product[]) {
  const clauses = text.split(/(?<=[，,。！？；;\n])/u);
  const names = products.map(p => p.title).filter(name => name.length >= 2);
  return clauses.map((clause, index) => {
    const next = clauses[index + 1]?.trim() ?? '';
    const previous = clauses[index - 1]?.trim() ?? '';
    const related = /[，,]$/u.test(clause) && /^(?:这(?:件|款|个)|它)?(?:并|也)?(?:不符合|不适合|不建议|不推荐|不合适|已下架|超(?:出)?预算)/u.test(next)
      && !next.includes('[商品:') && !names.some(name => next.includes(name));
    const example = /(?:反例|举例说明|不要选|不推荐)[，,]$/u.test(previous)
      && !previous.includes('[商品:') && /^\s*\[商品:/u.test(clause);
    if (!related && !example && !rejectedClaim.test(clause)) return clause;
    let safe = clause.replace(productMarker, '');
    for (const name of names) safe = safe.replaceAll(name, '这款商品');
    return safe;
  }).join('');
}
