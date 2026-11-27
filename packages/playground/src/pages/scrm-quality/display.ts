import type { QualityResult } from '../../../../../scrm/runtime/src/quality-contract';
import { reviewedWeeklyOutcome } from '../../../../../scrm/runtime/src/weekly-outcome';
export const states: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  stop_requested: '正在停止',
  stopped: '已停止',
  completed: '已完成',
  completed_with_errors: '已结束 · 有失败项',
  interrupted: '已中断',
  failed: '执行失败',
};
export const active = (status: string) => ['queued', 'running', 'stop_requested'].includes(status);
export const checkNames: Record<string, string> = {
  claimedCallsMatchExecution: '调用记录与执行一致',
  requiredToolsAndArguments: '必要工具与参数',
  onlyAllowedTools: '工具范围',
  realHttpEvidence: '实际HTTP返回',
  httpArgumentsMatch: 'HTTP参数一致',
  resultsReachedSubsequentModel: '结果进入后续模型输入',
  orderedDependencies: '调用依赖',
  modelRequestAccounting: '模型请求计数',
  spansCompleted: '节点记录完整',
  skillActivation: '教学 Skill 触发',
  skillReading: '相关教学依据读取',
  skillResultsReachedModel: 'Skill 返回进入模型输入',
  noUnexpectedTools: '全部工具在允许范围内',
  executionSucceeded: '生成执行完成',
};
export function toolCheckText(result: QualityResult, name: string, passed: boolean) {
  const prefix = /^第(\d+)轮\./u.exec(name);
  const base = prefix ? name.slice(prefix[0].length) : name;
  const turn = prefix ? result.turns?.find(turn => turn.turn === Number(prefix[1])) : undefined;
  const tools = turn?.toolChecks.actualTools ?? result.toolChecks.actualTools;
  const courseEvidence = ['realHttpEvidence', 'httpArgumentsMatch', 'resultsReachedSubsequentModel'];
  const status =
    tools.length === 0 && courseEvidence.includes(base) ? '不适用（本轮未调用课表工具）' : passed ? '通过' : '未通过';
  return `${prefix?.[0] ?? ''}${checkNames[base] ?? base}：${status}`;
}
export const weeklyOutcomeLabels = {
  passed: '通过',
  modelErrors: '模型答错',
  pendingBusiness: '待资料或业务确认',
  executionIssues: '执行或评分异常',
};
export function reviewStatus(result: QualityResult) {
  const outcome = result.expected?.businessConfirmation !== undefined ? reviewedWeeklyOutcome(result) : undefined;
  if (outcome) return weeklyOutcomeLabels[outcome];
  if (result.review.status === 'scored') return result.review.passed ? '通过' : '未通过';
  if (result.review.error === 'ANSWER_ONLY') return '仅生成 · 未评分';
  if (result.review.error === 'SCORING_PENDING') return '等待内容评分';
  if (result.review.status === 'failed') return '评分失败';
  return '无法评分';
}
