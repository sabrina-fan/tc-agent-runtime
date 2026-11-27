import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

type JsonObject = Record<string, unknown>;
type History = { role: string; text: string };
type Question = {
  id: string; category: string; question: string; businessLine: string; history?: History[];
  expectedBehavior: string; referenceScope: string; referenceAnswers: string[]; sourceIds: string[];
};
type Dataset = { datasetHash: string; snapshotId: string; limitations: string[]; records: Question[] };
type Freeze = { datasetHash: string; snapshotId: string; promptHash: string; policyHash: string; engineHash?: string; model?: string; runName?: string };
type Calls = { embeddingCalls?: number; routeCalls?: number; rerankCalls?: number; generateCalls?: number };
type Retrieval = { snapshotId?: string; sourceKey?: string; [key: string]: unknown };
type Response = {
  code?: string; outcome?: string; text?: string | null; message?: string; safeReply?: string | null;
  detail?: JsonObject; safeDiag?: JsonObject; observed?: Calls; timings?: Record<string, number>;
  sources?: { sourceId: string; evidenceId?: string; sourceKey: string; title: string; version?: string }[];
  selection?: { needsKnowledge?: boolean; sources?: string[]; reasonCodes?: string[] };
  retrieval?: Retrieval[]; elapsedMs?: number; warnings?: string[];
};
type Result = { id: string; category: string; http: number | null; elapsedMs: number; transportError?: string; response?: Response; questionHash?: string };
type Progress = { complete: boolean; completed: number; total: number; frozen: Freeze };
type InputSnapshot = { name: string; sha256: string; bytes: number; capturedAt: string };
type Batch = { records: Result[]; partialTail: boolean; parseErrors: number[] };

// 仅使用 Node 内置模块读取既有文件；不加载引擎、配置、数据库或任何模型客户端。
const output = resolve(import.meta.dirname, '../../../.workbuddy/output/material-review-20261111');
const prefix = 'self-eval-500-consolidated-v2';
const reportName = prefix + '-compare';
const snapshots: InputSnapshot[] = [];
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hash = (values: readonly unknown[]) => sha256(JSON.stringify(values));
function capture(name: string): string {
  const bytes = readFileSync(resolve(output, name));
  snapshots.push({ name, sha256: sha256(bytes), bytes: bytes.length, capturedAt: new Date().toISOString() });
  return bytes.toString('utf8');
}
const readJson = <T>(name: string): T => JSON.parse(capture(name)) as T;
function batch(name: string): Batch {
  if (!existsSync(resolve(output, name))) return { records: [], partialTail: false, parseErrors: [] };
  const raw = capture(name);
  const lines = raw.split('\n');
  const result: Batch = { records: [], partialTail: false, parseErrors: [] };
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try { result.records.push(JSON.parse(line) as Result); }
    catch {
      if (index === lines.length - 1 && !raw.endsWith('\n')) result.partialTail = true;
      else result.parseErrors.push(index + 1);
    }
  });
  return result;
}
const dataset = readJson<Dataset>('self-eval-500-questions.json');
const beforeFreeze = readJson<Freeze>('self-eval-500-freeze.json');
const afterFreeze = readJson<Freeze>(prefix + '-freeze.json');
const beforeBatch = batch('self-eval-500-results.jsonl');
const afterBatch = batch(prefix + '-results.jsonl');
const beforeProgress = existsSync(resolve(output, 'self-eval-500-progress.json'))
  ? readJson<Progress>('self-eval-500-progress.json') : null;
const afterProgress = existsSync(resolve(output, prefix + '-progress.json'))
  ? readJson<Progress>(prefix + '-progress.json') : null;

// 必须与主评测脚本的冻结表达式一致；报告文件绝不加入 engineFiles。
const engineFiles = ['multi-rag-pipeline.ts', 'multi-rag-contract.ts', 'multi-rag-model.ts', 'multi-rag-router.ts', 'live-rag-server.ts', 'live-rag-store.ts', 'rag-model.ts', 'rag-retrieval.ts', 'reply-policy.ts'];
const runner = readFileSync(new URL('live-rag-eval.ts', import.meta.url), 'utf8');
const runnerList = runner.match(/const engineFiles\s*=\s*\[([^\]]+)\]/u)?.[1];
const runnerFiles = runnerList ? [...runnerList.matchAll(/'([^']+)'/gu)].map(match => match[1]) : [];
const engineHash = () => hash(engineFiles.map(name => [name, readFileSync(new URL(name, import.meta.url), 'utf8')]));
const currentEngineHash = engineHash();
const runnerFreezeExpressionMatches = /engineHash:\s*multiRagHash\(engineFiles\.map\(name=>\[name,readFileSync\(new URL\(name,import\.meta\.url\),'utf8'\)\]\)\)/u.test(runner);
const expectedIds = Array.from({ length: 500 }, (_, index) => `eval-${String(index + 1).padStart(3, '0')}`);
const questions = new Map(dataset.records.map(question => [question.id, question]));
const before = new Map(beforeBatch.records.map(result => [result.id, result]));
const after = new Map(afterBatch.records.map(result => [result.id, result]));
const increment = (counts: Record<string, number>, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
const status = (result?: Result) => result ? result.transportError ?? result.response?.code ?? result.response?.outcome ?? String(result.http) : 'not_run';
const error = (result: Result) => result.http !== 200 || Boolean(result.transportError || result.response?.code);
const generated = (result: Result) => !error(result) && Boolean(result.response?.text?.trim());
function branch(result?: Result): string {
  if (!result) return 'not_run';
  if (error(result)) return 'error';
  if (generated(result) && ['answered', 'partial'].includes(result.response?.outcome ?? '')) return 'knowledge_generated';
  if (generated(result) && result.response?.outcome === 'conversational') return 'conversation';
  return 'unanswered';
}
const callLimits = { embeddingCalls: 5, routeCalls: 1, rerankCalls: 1, generateCalls: 1 } satisfies Required<Calls>;
const callKeys = Object.keys(callLimits) as (keyof Calls)[];
function checkBatch(input: Batch, freeze: Freeze) {
  const ids = new Set<string>();
  const duplicateIds: string[] = [], unknownIds: string[] = [], categoryMismatches: string[] = [];
  const mismatchedSnapshots: { id: string; event: number; actual: string | null }[] = [];
  const excessiveAttempts: { id: string; calls: Calls }[] = [];
  const invalidCallCounts: string[] = [], missingCallCounts: string[] = [], questionHashMismatches: string[] = [];
  const noRetrievalEventIds: string[] = [];
  let retrievalEvents = 0, explicitQuestionHashCount = 0;
  for (const result of input.records) {
    if (ids.has(result.id)) duplicateIds.push(result.id);
    ids.add(result.id);
    const question = questions.get(result.id);
    if (!question) unknownIds.push(result.id);
    else {
      if (result.category !== question.category) categoryMismatches.push(result.id);
      if (result.questionHash !== undefined) {
        explicitQuestionHashCount++;
        if (result.questionHash !== hash([question])) questionHashMismatches.push(result.id);
      }
    }
    const events = result.response?.retrieval ?? [];
    if (!events.length) noRetrievalEventIds.push(result.id);
    events.forEach((event, index) => {
      retrievalEvents++;
      if (event.snapshotId !== freeze.snapshotId || event.snapshotId !== afterFreeze.snapshotId)
        mismatchedSnapshots.push({ id: result.id, event: index, actual: event.snapshotId ?? null });
    });
    const calls = result.response?.observed;
    if (!calls || callKeys.some(key => calls[key] === undefined)) missingCallCounts.push(result.id);
    if (calls && callKeys.some(key => calls[key] !== undefined && (!Number.isInteger(calls[key]) || calls[key]! < 0))) invalidCallCounts.push(result.id);
    if (calls && callKeys.some(key => (calls[key] ?? 0) > callLimits[key])) excessiveAttempts.push({ id: result.id, calls });
  }
  return {
    recordCount: input.records.length, uniqueIds: ids.size, duplicateIds, unknownIds, categoryMismatches,
    missingIds: expectedIds.filter(id => !ids.has(id)), retrievalEvents, mismatchedSnapshots, noRetrievalEventIds,
    excessiveAttempts, invalidCallCounts, missingCallCounts, explicitQuestionHashCount, questionHashMismatches,
    partialTail: input.partialTail, parseErrors: input.parseErrors,
  };
}
const beforeIntegrity = checkBatch(beforeBatch, beforeFreeze);
const afterIntegrity = checkBatch(afterBatch, afterFreeze);
const sameFreeze = (left: Freeze, right: Freeze) => JSON.stringify(Object.entries(left).sort()) === JSON.stringify(Object.entries(right).sort());
const progressCheck = (progress: Progress | null, freeze: Freeze, records: number) => ({
  present: progress !== null, complete: progress?.complete ?? false, completed: progress?.completed ?? null,
  frozenMatches: progress ? sameFreeze(progress.frozen, freeze) : null,
  observedMinusProgress: progress ? records - progress.completed : null,
  note: 'progress每25题落盘，运行中可能滞后；不把progress缺失或滞后伪装成完整批次。',
});
const beforeProgressCheck = progressCheck(beforeProgress, beforeFreeze, before.size);
const afterProgressCheck = progressCheck(afterProgress, afterFreeze, after.size);
const datasetHashMatches = hash(dataset.records) === dataset.datasetHash
  && beforeFreeze.datasetHash === dataset.datasetHash && afterFreeze.datasetHash === dataset.datasetHash;
const datasetIdsValid = dataset.records.length === 500 && questions.size === 500 && expectedIds.every(id => questions.has(id));
const snapshotFreezeMatches = dataset.snapshotId === beforeFreeze.snapshotId && dataset.snapshotId === afterFreeze.snapshotId;
const engineFileListMatches = JSON.stringify(runnerFiles) === JSON.stringify(engineFiles);
const reportExcludedFromEngineFreeze = !runnerFiles.some(name => name.includes('eval-compare') || name.includes('-compare.html') || name.includes('-compare.json'));
const cleanBatch = (check: ReturnType<typeof checkBatch>) => !check.duplicateIds.length && !check.unknownIds.length
  && !check.categoryMismatches.length && !check.mismatchedSnapshots.length && !check.excessiveAttempts.length
  && !check.invalidCallCounts.length && !check.questionHashMismatches.length && !check.parseErrors.length;
const integrityPass = datasetIdsValid && new Set(dataset.records.map(question => question.question)).size === 500
  && datasetHashMatches && snapshotFreezeMatches && cleanBatch(beforeIntegrity) && cleanBatch(afterIntegrity)
  && engineFileListMatches && runnerFreezeExpressionMatches && reportExcludedFromEngineFreeze
  && currentEngineHash === afterFreeze.engineHash && beforeFreeze.policyHash === afterFreeze.policyHash
  && (beforeProgressCheck.frozenMatches !== false) && (afterProgressCheck.frozenMatches !== false);
const dataComplete = beforeIntegrity.missingIds.length === 0 && afterIntegrity.missingIds.length === 0
  && !beforeBatch.partialTail && !afterBatch.partialTail;
const complete = dataComplete && integrityPass && beforeProgress?.complete === true && afterProgress?.complete === true
  && beforeProgress.completed === 500 && afterProgress.completed === 500 && beforeProgress.total === 500 && afterProgress.total === 500;
const quantile = (values: number[], percentile: number) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.ceil(sorted.length * percentile) - 1] : null;
};
function stats(records: Result[]) {
  const statuses: Record<string, number> = {}, branches: Record<string, number> = {};
  const reasons: Record<string, number> = {}, stages: Record<string, number> = {}, reasonStage: Record<string, number> = {};
  const inferredStages: Record<string, number> = {}, callSums: Record<string, number> = {}, callMax: Record<string, number> = {};
  const callHistograms: Record<string, Record<string, number>> = Object.fromEntries(callKeys.map(key => [key, {}]));
  let safeReplyCount = 0, errorCount = 0;
  for (const result of records) {
    increment(statuses, status(result)); increment(branches, branch(result));
    if (typeof result.response?.safeReply === 'string' && result.response.safeReply.trim()) safeReplyCount++;
    for (const key of callKeys) {
      const value = result.response?.observed?.[key];
      increment(callHistograms[key], value === undefined ? 'unknown' : String(value));
      if (value !== undefined) { callSums[key] = (callSums[key] ?? 0) + value; callMax[key] = Math.max(callMax[key] ?? 0, value); }
    }
    if (!error(result)) continue;
    errorCount++;
    const diagnostic = result.response?.detail ?? result.response?.safeDiag;
    const stage = String(diagnostic?.stage ?? 'unknown_not_recorded');
    const reason = String(diagnostic?.reason ?? 'unknown_not_recorded');
    increment(stages, stage); increment(reasons, reason); increment(reasonStage, stage + ' / ' + reason);
    const calls = result.response?.observed;
    increment(inferredStages, !calls ? 'unknown' : calls.generateCalls ? 'generation_or_validation'
      : calls.rerankCalls ? 'after_rerank_before_generation' : 'before_rerank');
  }
  const latencyBranches = ['knowledge_generated', 'conversation', 'unanswered', 'error'];
  return {
    completed: records.length, http200: records.filter(result => result.http === 200).length,
    statuses, branches, knowledgeGenerated: branches.knowledge_generated ?? 0, conversation: branches.conversation ?? 0,
    unanswered: branches.unanswered ?? 0, errors: errorCount, safeReplyCount,
    safeReplyIsSuccess: false, http200IsCorrectness: false,
    diagnosticStageCounts: stages, diagnosticReasonCounts: reasons, diagnosticReasonStageCounts: reasonStage,
    inferredFailureStageCounts: inferredStages,
    callAttempts: { limits: callLimits, totals: callSums, maxima: callMax, histograms: callHistograms,
      note: 'observed为尝试次数，不等于成功调用、供应商内部重试或账单。embedding允许QA改写后第5次；缺字段记unknown，不当作0。' },
    latencyByBranch: Object.fromEntries(latencyBranches.map(name => {
      const group = records.filter(result => branch(result) === name);
      return [name, { count: group.length, p50Ms: quantile(group.map(result => result.elapsedMs), .5), p95Ms: quantile(group.map(result => result.elapsedMs), .95),
        generationAttemptCount: group.filter(result => (result.response?.observed?.generateCalls ?? 0) > 0).length,
        generationP50Ms: quantile(group.filter(result => (result.response?.observed?.generateCalls ?? 0) > 0).map(result => result.response?.timings?.generationMs ?? NaN), .5),
        generationP95Ms: quantile(group.filter(result => (result.response?.observed?.generateCalls ?? 0) > 0).map(result => result.response?.timings?.generationMs ?? NaN), .95) }];
    })),
  };
}
const sampleIds = ['eval-003', 'eval-023', 'eval-286', 'eval-296', 'eval-306', 'eval-476', 'eval-486', 'eval-491', 'eval-072'];
const scope = {
  repairedEngineeringScope: ['自然答复分支', '历史上下文与实体prompt', '按intent核对证据覆盖（lexical，不是semantic）', '错误分类与安全诊断', '证据replay safety', 'timeout分类（不等于availability已改善）', '回复policy不绕过'],
  unresolved: ['业务规则未获批准；历史知识不能当现行事实', 'operation-guides只有标题/目录，没有指南正文', '正则隐私过滤不代表完整去标识；未知隐私风险未解决', 'baseline多答案60问只来自10个知识点', '连续追问使用synthetic history和人为组号', '自建题与知识库重叠，不是独立外部业务验收集'],
  evaluation: '按用户要求先完成所有工程repair，再冻结v2统一一轮；本脚本只比较既有落盘数据，不追加模型评审，不读取或合并baseline judge结果。',
  quality: '未逐题业务评分；v2质量仅抽查。样本按钮只是静态复核清单，未完成题不伪造抽查结论。差异不自动等于更好；无自动质量分或正确率。',
  performance: '前后均为4并发，但不是paired A/B；运行时段、供应商状态、分支构成及partial样本均可能不同，耗时仅作改善参考，不作因果结论。',
};
// 脱敏只是展示层的保守过滤，不宣称解决全部隐私风险；不输出来源locator或正文。
const safeText = (value: unknown) => String(value ?? '')
  .replace(/https?:\/\/[^\s<>"']+/giu, '[链接已隐藏]')
  .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu, '[邮箱已隐藏]')
  .replace(/(?<!\d)(?:\+?86[\s-]*)?1[3-9](?:[\s-]*\d){9}(?!\d)/gu, '[手机号已隐藏]')
  .replace(/(?<!\d)\d{17}[\dXx](?!\d)/gu, '[证件号已隐藏]')
  .replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|Bearer\s+\S+|wxid[_-][\w-]+)/gu, '[凭证或标识已隐藏]');
const safeHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : value ? sha256(String(value)) : null;
function view(result?: Result) {
  if (!result) return null;
  return {
    status: status(result), code: result.response?.code ?? null, outcome: result.response?.outcome ?? null,
    branch: branch(result), http: result.http, text: safeText(result.response?.text),
    message: safeText(result.response?.message), safeReply: safeText(result.response?.safeReply),
    transportError: safeText(result.transportError), detail: result.response?.detail ?? null, safeDiag: result.response?.safeDiag ?? null,
    elapsedMs: result.elapsedMs, serverElapsedMs: result.response?.elapsedMs ?? null,
    calls: result.response?.observed ?? null, timings: result.response?.timings ?? null,
    selection: result.response?.selection ?? null, warnings: result.response?.warnings ?? [],
    sources: (result.response?.sources ?? []).map(source => ({ sourceId: safeText(source.sourceId), sourceKey: safeText(source.sourceKey),
      title: safeText(source.title), evidenceHash: safeHash(source.evidenceId), versionHash: safeHash(source.version) })),
    retrieval: result.response?.retrieval ?? [],
  };
}
const rows = dataset.records.map(question => {
  const left = before.get(question.id), right = after.get(question.id);
  const leftView = view(left), rightView = view(right);
  const changedState = !left || !right ? 'pending' : status(left) !== status(right) ? 'status_changed'
    : branch(left) !== branch(right) ? 'branch_changed' : left.response?.text !== right.response?.text ? 'text_changed' : 'unchanged';
  return {
    id: question.id, category: question.category, question: safeText(question.question),
    history: (question.history ?? []).map(message => ({ role: message.role, text: safeText(message.text) })),
    questionHash: hash([question]), requestHash: hash([question.question, question.businessLine, question.history ?? []]),
    hashScope: '由共享冻结dataset逐题计算；原始results未逐条记录请求hash时，不能声称独立验证实际发送内容。',
    changedState, before: leftView, after: rightView,
    reference: { scope: question.referenceScope, expectedBehavior: safeText(question.expectedBehavior),
      answers: question.referenceAnswers.map(safeText), sourceHashes: question.sourceIds.map(safeHash), currentTruth: false },
  };
});
const beforeStats = stats(beforeBatch.records), afterStats = stats(afterBatch.records);
const categoryStats = Object.fromEntries([...new Set(dataset.records.map(question => question.category))].map(category => [category, {
  total: dataset.records.filter(question => question.category === category).length,
  before: stats(beforeBatch.records.filter(result => result.category === category)),
  after: stats(afterBatch.records.filter(result => result.category === category)),
}]));
const changedStateCounts: Record<string, number> = {};
rows.forEach(row => increment(changedStateCounts, row.changedState));
const integrity = {
  pass: integrityPass, datasetIdsValid, uniqueQuestions: new Set(dataset.records.map(question => question.question)).size,
  datasetHashMatches, snapshotFreezeMatches, policyHashMatches: beforeFreeze.policyHash === afterFreeze.policyHash,
  engineFiles, engineFileListMatches, runnerFreezeExpressionMatches, reportExcludedFromEngineFreeze,
  currentEngineHash, frozenEngineHash: afterFreeze.engineHash ?? null, engineCurrentHashMatches: currentEngineHash === afterFreeze.engineHash,
  baselineEngineHashAvailable: Boolean(beforeFreeze.engineHash),
  requestIdentityLimit: '同题依据共享datasetHash+500ID及逐题hash。原始记录只有ID/category而非请求正文，无法从results独立证明发送内容；不补造baseline请求hash。',
  retrievalLimit: '检查每一个已记录retrieval事件对冻结v2；无事件可能提前失败或走对话分支，不等于已证明完成检索。错误响应未暴露的事件无法离线复原。',
  before: beforeIntegrity, after: afterIntegrity, progress: { before: beforeProgressCheck, after: afterProgressCheck },
};
const summary = {
  complete, dataComplete, generatedAt: new Date().toISOString(), total: 500, concurrency: { before: 4, after: 4, pairedAB: false },
  scope, sampleIds, sampleAvailability: sampleIds.map(id => ({ id, before: before.has(id), after: after.has(id) })),
  before: beforeStats, after: afterStats, changedStateCounts, categoryStats,
  qualityScore: null, businessScoredPerQuestion: false, baselineJudgeMerged: false, additionalModelReviewCalls: 0,
};
const report = { ...summary, integrity, freezes: { before: beforeFreeze, after: afterFreeze }, inputSnapshots: snapshots, rows };
const escape = (value: unknown): string => String(value ?? '').replace(/[&<>"']/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
const jsonText = (value: unknown) => escape(safeText(JSON.stringify(value, null, 2)));
const stateLabels: Record<string, string> = { pending: '等待v2或基线', status_changed: '状态变化', branch_changed: '分支变化', text_changed: '仅答复文字变化', unchanged: '状态与文字相同' };
function panel(label: string, result: ReturnType<typeof view>): string {
  if (!result) return `<section class="side"><h3>${escape(label)}</h3><p class="muted">尚未落盘；不是失败，也不算成功。</p></section>`;
  return `<section class="side"><h3>${escape(label)}</h3><p><strong>${escape(result.status)}</strong> · HTTP ${escape(result.http ?? '—')} · ${escape(result.branch)}</p>
<pre class="answer">${escape(result.text || '无生成答复')}</pre>
${result.safeReply ? `<p class="warning">策略安全提示（safeReply，不计成功）</p><pre>${escape(result.safeReply)}</pre>` : ''}
<p>${escape(result.message)} ${escape(result.transportError)}</p>
<p>端到端 ${escape(result.elapsedMs)}ms · 服务端 ${escape(result.serverElapsedMs ?? '未记录')}ms</p>
<h4>调用尝试次数 / 分阶段耗时</h4><pre>${jsonText({ calls: result.calls, timings: result.timings })}</pre>
<h4>状态详情与安全诊断（缺失不补造）</h4><pre>${jsonText({ code: result.code, outcome: result.outcome, detail: result.detail, safeDiag: result.safeDiag })}</pre>
<details><summary>来源标题与安全hash（${result.sources.length}）</summary>${result.sources.map(source => `<p>${escape(source.sourceId)} · ${escape(source.sourceKey)} · ${escape(source.title)}<br><code>evidence ${escape(source.evidenceHash ?? '未记录')}<br>version ${escape(source.versionHash ?? '未记录')}</code></p>`).join('') || '<p>无引用来源</p>'}</details>
<details><summary>选源、告警与全部已记录retrieval事件</summary><pre>${jsonText({ selection: result.selection, warnings: result.warnings, retrieval: result.retrieval })}</pre></details></section>`;
}
const cards = rows.map(row => `<article id="${escape(row.id)}" data-category="${escape(row.category)}" data-state="${escape(row.changedState)}"><details class="question"><summary><span>${escape(row.id)} · ${escape(row.category)}</span><span>${escape(row.before?.status ?? 'not_run')} → ${escape(row.after?.status ?? 'not_run')} · ${escape(stateLabels[row.changedState])}</span></summary>
<h3>原问题</h3><pre>${escape(row.question)}</pre><h4>原始history（不是浏览器记忆）</h4><pre>${jsonText(row.history)}</pre>
<p class="muted">question hash <code>${escape(row.questionHash)}</code><br>request hash <code>${escape(row.requestHash)}</code><br>${escape(row.hashScope)}</p>
<div class="comparison">${panel('Before · baseline', row.before)}${panel('After · consolidated-v2', row.after)}</div>
<details class="reference"><summary>折叠参考：历史知识快照 / 行为检查点，不是当前truth</summary><p>${escape(row.reference.expectedBehavior)}</p><p>referenceScope: ${escape(row.reference.scope)}</p><pre>${escape(row.reference.answers.join('\n\n'))}</pre></details></details></article>`).join('');
const metrics = [
  ['已落盘题数', beforeStats.completed, afterStats.completed], ['HTTP 200（非正确率）', beforeStats.http200, afterStats.http200],
  ['知识生成（非业务评分）', beforeStats.knowledgeGenerated, afterStats.knowledgeGenerated], ['自然对话', beforeStats.conversation, afterStats.conversation],
  ['未回答 / 无证据 / not_applicable', beforeStats.unanswered, afterStats.unanswered], ['异常及策略拦截', beforeStats.errors, afterStats.errors],
  ['safeReply（不计成功）', beforeStats.safeReplyCount, afterStats.safeReplyCount],
].map(([label, left, right]) => `<tr><th>${escape(label)}</th><td>${escape(left)}</td><td>${escape(right)}</td></tr>`).join('');
const latencyRows = Object.keys(beforeStats.latencyByBranch).map(name => {
  const left = beforeStats.latencyByBranch[name], right = afterStats.latencyByBranch[name];
  return `<tr><th>${escape(name)}</th><td>${escape(left.count)}</td><td>${escape(left.p50Ms ?? '—')} / ${escape(left.p95Ms ?? '—')}</td><td>${escape(right.count)}</td><td>${escape(right.p50Ms ?? '—')} / ${escape(right.p95Ms ?? '—')}</td></tr>`;
}).join('');
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'"><title>500题冻结回归 · Before / After</title><style>
:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:#172637;font:15px/1.7 system-ui,sans-serif}main{max-width:1100px;margin:auto;padding:32px 20px 70px}h1{font-size:28px;line-height:1.35}h2{font-size:20px}h3{font-size:16px}h4{font-size:14px;margin-bottom:6px}.box,article{background:#fff;border:1px solid #dbe1e8;border-radius:9px;padding:18px 22px;margin:16px 0}.muted{color:#566577}.warning{color:#80530c}.badge{display:inline-block;background:#e9eff7;border:1px solid #c9d5e4;padding:4px 10px;border-radius:5px;font-weight:600}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;margin:8px 0 16px}code{font-size:12px;overflow-wrap:anywhere}summary{cursor:pointer;display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;font-weight:600}summary:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #3372b5;outline-offset:3px}.comparison{display:grid;grid-template-columns:1fr 1fr;gap:18px}.side{min-width:0;border:1px solid #e1e6ed;padding:14px;border-radius:6px}.answer{background:#f7f9fc;padding:12px}.reference{margin-top:16px;border-top:1px solid #dbe1e8;padding-top:12px}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px;border-bottom:1px solid #e2e7ee}th{font-weight:600}.scroll{overflow-x:auto}label{display:inline-flex;flex-direction:column;margin:6px 12px 6px 0;gap:4px}input,select,button{font:inherit;border:1px solid #bac6d4;background:white;color:#172637;border-radius:5px;padding:7px 10px}button{cursor:pointer;margin:4px}button:hover{background:#edf3fa}article[hidden]{display:none}article:target{border-color:#3372b5}.focus{box-shadow:0 0 0 3px #bdd5ef}details>summary{margin-bottom:6px}@media(max-width:760px){.comparison{grid-template-columns:1fr}main{padding:20px 12px}.box,article{padding:14px}h1{font-size:23px}}
</style></head><body><main><header><span class="badge">${complete ? 'COMPLETE · 500 / 500' : 'PARTIAL / 待完整校验'}</span><h1>500题冻结回归 · Before / After</h1><p>基线 ${before.size}/500 · v2 ${after.size}/500 · complete=${complete} · integrity=${integrityPass ? 'PASS' : 'FAIL'} · ${escape(summary.generatedAt)}</p><p class="warning">未逐题业务评分；v2质量仅抽查。200不是正确率，差异不自动等于更好；safeReply不是成功答复。没有judge评分，也未合并baseline judge评审v2。</p></header>
<section class="box"><h2>本轮scope与未解决限制</h2><p>${escape(scope.evaluation)}</p><p>冻结v2工程修复范围（不是本报告新增修复，也不等于业务批准）：${escape(scope.repairedEngineeringScope.join('；'))}。</p><ul>${scope.unresolved.map(text => `<li>${escape(text)}</li>`).join('')}</ul><p>${escape(scope.quality)}</p><p>${escape(scope.performance)}</p><p>仅按输入落盘快照生成；不自动刷新、不会发模型请求。partial报告不外推500题总量，未落盘题标为pending。</p></section>
<section class="box"><h2>执行统计，不是质量分</h2><table><thead><tr><th>口径</th><th>Before</th><th>After</th></tr></thead><tbody>${metrics}</tbody></table><details><summary>原始状态计数、错误reason/stage及调用attempt统计</summary><h3>Before</h3><pre>${jsonText(beforeStats)}</pre><h3>After</h3><pre>${jsonText(afterStats)}</pre><p>unknown_not_recorded表示未记录诊断；inferredFailureStage只是按调用计数推断的执行位置，不宣称根因。超时分类变化不等于服务可用性改善。</p></details><details><summary>按category统计与changed state计数</summary><pre>${jsonText({ changedStateCounts, categoryStats })}</pre></details></section>
<section class="box"><h2>分支耗时 · 端到端P50 / P95（ms）</h2><p>${escape(scope.performance)}</p><div class="scroll"><table><thead><tr><th>分支</th><th>Before N</th><th>Before P50 / P95</th><th>After N</th><th>After P50 / P95</th></tr></thead><tbody>${latencyRows}</tbody></table></div><p>knowledge_generated与conversation不混算；unanswered、error单列。generationMs分位数也按分支列在执行统计中，仅纳入generateCalls&gt;0且记录了generationMs的请求。计时可能重叠，不能简单相加当总时长。</p></section>
<section class="box"><h2>冻结、同题与snapshot审计</h2><p>datasetHash <code>${escape(dataset.datasetHash)}</code><br>snapshotId <code>${escape(afterFreeze.snapshotId)}</code><br>engineCurrentHash check: ${currentEngineHash === afterFreeze.engineHash ? 'MATCH' : 'MISMATCH'}；报告不在冻结engineFiles中。</p><p>${escape(integrity.requestIdentityLimit)}</p><p>${escape(integrity.retrievalLimit)}</p><details><summary>完整审计 / 输入文件hash / freeze / progress</summary><pre>${jsonText({ integrity, freezes: report.freezes, inputSnapshots: snapshots })}</pre></details></section>
<section class="box"><h2>静态样本定位 · 不自动判优</h2><p>固定复核清单：自然分支、实体、多诉求、上下文、权益及隐私承诺；待v2落盘后对照，不伪造结论。</p>${sampleIds.map(id => `<button type="button" data-focus="${escape(id)}">${escape(id)}${after.has(id) ? '' : ' · 待v2'}</button>`).join('')}</section>
<section class="box"><h2>逐题对照</h2><label>Category<select id="category"><option value="">全部分类</option>${[...new Set(rows.map(row => row.category))].map(category => `<option value="${escape(category)}">${escape(category)}</option>`).join('')}</select></label><label>Changed state<select id="state"><option value="">全部变化状态</option>${Object.entries(stateLabels).map(([value, label]) => `<option value="${escape(value)}">${escape(label)}</option>`).join('')}</select></label><label>搜索ID / 问题 / history / 答复<input id="search" type="search" placeholder="输入关键词" autocomplete="off"></label><p id="visible-count" role="status" aria-live="polite">共 ${rows.length} 题</p></section>
${cards}<footer class="muted"><p>只读离线报告 · 无远程资源 / 无额外模型评审 · 历史参考默认折叠，不代表当前业务真值。</p></footer></main><script>
'use strict';
const articles=Array.from(document.querySelectorAll('article[data-category]'));
const category=document.getElementById('category');
const state=document.getElementById('state');
const search=document.getElementById('search');
const indexed=articles.map(node=>({node,text:(node.textContent||'').toLocaleLowerCase()}));
function filter(){let visible=0;const term=search.value.trim().toLocaleLowerCase();for(const item of indexed){const node=item.node;node.hidden=Boolean((category.value&&node.dataset.category!==category.value)||(state.value&&node.dataset.state!==state.value)||(term&&!item.text.includes(term)));if(!node.hidden)visible++;}document.getElementById('visible-count').textContent='显示 '+visible+' / '+articles.length+' 题';}
category.addEventListener('change',filter);state.addEventListener('change',filter);search.addEventListener('input',filter);
for(const button of document.querySelectorAll('button[data-focus]'))button.addEventListener('click',()=>{category.value='';state.value='';search.value='';filter();const target=document.getElementById(button.dataset.focus);if(!target)return;for(const node of articles)node.classList.remove('focus');target.classList.add('focus');const detail=target.querySelector('details.question');detail.open=true;const heading=detail.querySelector('summary');heading.focus();target.scrollIntoView({block:'start',behavior:'auto'});});
</script></body></html>`;
if (engineHash() !== currentEngineHash) throw new Error('COMPARE_ENGINE_CHANGED_DURING_READ');
writeFileSync(resolve(output, reportName + '.json'), JSON.stringify(report, null, 2), 'utf8');
writeFileSync(resolve(output, reportName + '.html'), html, 'utf8');
console.log(JSON.stringify({ complete, dataComplete, integrityPass, before: before.size, after: after.size,
  engineCurrentHashMatches: integrity.engineCurrentHashMatches, reportExcludedFromEngineFreeze,
  sampleIds, qualityScore: null, outputFiles: [reportName + '.html', reportName + '.json'] }));
if (!integrityPass) process.exitCode = 1;
