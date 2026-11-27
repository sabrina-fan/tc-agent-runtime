/**
 * 生成后风险规则：全部为确定性正则，不调用模型、不引入第二判定者。
 * 只产出"命中哪条规则、命中原文片段"，供宿主决定如何标记；本模块不做任何发送判断。
 *
 * 规则来源见 scrm/docs/reply-redesign 讨论记录：
 * A2 承诺后果、A3 声称已执行、B1 具体数字无引用、B3 绝对化语气且无限定语。
 */

export const riskRuleIds = ['A2_PROMISE', 'A3_EXECUTED', 'B1_UNSOURCED_NUMBER', 'B3_UNQUALIFIED_CERTAINTY'] as const;
export type RiskRuleId = (typeof riskRuleIds)[number];

export const riskRuleLabels: Record<RiskRuleId, string> = {
  A2_PROMISE: '出现效果、退款或资格承诺',
  A3_EXECUTED: '声称已提交、已生效等执行结果',
  B1_UNSOURCED_NUMBER: '给出具体数字但本轮没有引用依据',
  B3_UNQUALIFIED_CERTAINTY: '绝对化结论且未加限定',
};

export type RiskHit = Readonly<{ ruleId: RiskRuleId; matches: readonly string[] }>;

export type RiskScanInput = Readonly<{
  /** 已去掉引用标记的对外正文。 */
  text: string;
  /** 本轮是否存在可用引用；决定 B1 是否成立。 */
  hasCitations: boolean;
}>;

/** 单条回复最多记录的命中片段数，避免日志被长文本撑爆。 */
const MAX_MATCHES = 6;

/** 否定前缀：命中词紧跟这些字样时不算风险（"不保证""无法提交"）。 */
const negation = /(?:不|没|无|未|别|勿|非)[^，。；、\n]{0,3}$/u;

function collect(text: string, pattern: RegExp): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > 0 && negation.test(text.slice(Math.max(0, index - 6), index))) continue;
    const snippet = match[0].trim();
    if (snippet && !found.includes(snippet)) found.push(snippet);
    if (found.length >= MAX_MATCHES) break;
  }
  return found;
}

/** A2：效果、退款、资格承诺。要求"承诺词 + 后果"，避免把中性描述算进来。 */
const a2Pattern = /(?:保证|保过|包过|包会|百分百|100\s*%|一定能(?:赚|过|拿|学会)|肯定能(?:赚|过|拿)|无条件退|全额退|随时退|不满意就退|永久有效|永久回看|无限次|终身|不会再收(?:费|钱))/gu;

/** A3：声称已经代学员执行过动作，或承诺稍后由自己跟进。 */
const a3Pattern = /(?:已(?:经)?(?:帮你|为你|替你|给您)?(?:提交|处理|转交|申请|登记|修改|开通|延期|安排|反馈|核查|核实)|已生效|已受理|已开通|正在(?:帮你|为您|为你)?(?:处理|核查|核实)|帮你查|给你查|我这边(?:帮你|给你)|稍后(?:回复|联系|答复)|会尽快(?:联系|回复|处理)|回访你)/gu;

/** B1：具体数字 + 单位，视为"事实性断言"，本轮无引用时风险成立。 */
const b1Pattern = /(?:\d+(?:\.\d+)?\s*(?:天|日|号|点|小时|分钟|周|个月|年|元|块|折|名|人|期|节课|次课|分))|(?:\d+\s*%)/gu;

/** B3：绝对化语气。命中后再看全文有没有限定词。 */
const b3Pattern = /(?:绝对|肯定|必然|一定能|肯定能|没问题|放心吧|完全可以|一定能过|就是最好的|百分百)/gu;

/** 限定词：出现任一项时，B3 不成立（说明模型自己已保留余地）。 */
const qualifier = /(?:以(?:实际|官方|最新)?通知为准|需(?:要)?确认|待确认|无法确认|不确定|请核对|建议(?:咨询|联系)|具体以|以实际|暂无|不一定|视情况|需人工)/u;

export function detectReplyRisks(input: RiskScanInput): RiskHit[] {
  const text = input.text.replace(/\r\n?/gu, '\n');
  const hits: RiskHit[] = [];

  const promise = collect(text, a2Pattern);
  if (promise.length) hits.push({ ruleId: 'A2_PROMISE', matches: promise });

  const executed = collect(text, a3Pattern);
  if (executed.length) hits.push({ ruleId: 'A3_EXECUTED', matches: executed });

  if (!input.hasCitations) {
    const numbers = collect(text, b1Pattern);
    if (numbers.length) hits.push({ ruleId: 'B1_UNSOURCED_NUMBER', matches: numbers });
  }

  if (!qualifier.test(text)) {
    const certainty = collect(text, b3Pattern);
    if (certainty.length) hits.push({ ruleId: 'B3_UNQUALIFIED_CERTAINTY', matches: certainty });
  }

  return hits;
}

/** 命中规则 ID 列表，便于只记录 ID 的地方使用。 */
export function riskRuleIdsOf(hits: readonly RiskHit[]): RiskRuleId[] {
  return hits.map(hit => hit.ruleId);
}

/**
 * 审核档位：只表达「老师该不该直接发」，不参与任何放行判定。
 * high 不建议直接发送；medium 请核对后发送；low 未发现需确认之处。
 */
export type ReviewLevel = 'high' | 'medium' | 'low';

/**
 * 唯一升为 high（红）的审核原因：命中受限词表（policy check）。
 * 只有这一类是「内容本身不能发出去」，其余原因都属于「发之前要核对」。
 */
const highReasons: ReadonlySet<string> = new Set(['POLICY_BLOCKED']);

/** 一票升为 medium（黄）的审核原因：依据缺失、引用无效、已脱敏、模型要求转人工、缺引用。 */
const mediumReasons: ReadonlySet<string> = new Set([
  'NO_EVIDENCE', 'INVALID_CITATION', 'PRIVACY_REDACTED',
  'MODEL_REQUESTS_HUMAN', 'MISSING_CITATION',
]);

export type ReviewLevelInput = Readonly<{
  /** 现有 reviewDisposition.reasons，本函数只读取、不修改。 */
  reasons: readonly string[];
  /** 同一次 detectReplyRisks 的命中结果。 */
  hits: readonly RiskHit[];
  /** 对外正文长度（已去引用标记）。 */
  textLength?: number;
  /** 是否存在可审核候选；缺省视为存在，兼容旧调用。 */
  candidateAvailable?: boolean;
}>;

export function classifyReviewLevel(input: ReviewLevelInput): ReviewLevel {
  // 红只剩一种：命中受限词表。这一条即使没有候选也要红，因为它说明内容本身出了问题。
  if (input.reasons.some(reason => highReasons.has(reason))) return 'high';
  // 没有候选可发：不能给出「未发现需确认之处」，但也不属于内容违规，归黄。
  if (input.candidateAvailable === false) return 'medium';
  if (input.reasons.some(reason => mediumReasons.has(reason))) return 'medium';
  // A2 承诺 / A3 声称已执行 / B1 无据数字 / B3 绝对化，一律只到黄。
  if (input.hits.length) return 'medium';
  return 'low';
}
