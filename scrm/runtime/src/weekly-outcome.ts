import type { QualityResult } from './quality-contract.js';

export function weeklyOutcome(row: QualityResult) {
  if (row.generationStatus === 'running' || row.review.error === 'SCORING_PENDING') return undefined;
  if (row.generationStatus === 'failed') return 'executionIssues';
  if (row.review.status === 'scored' && row.review.passed === false) return 'modelErrors';
  if (row.toolGradingScope !== 'not_applicable' && !row.toolChecks.passed) return 'executionIssues';
  if (row.review.status === 'pending_business') return 'pendingBusiness';
  return row.review.passed ? 'passed' : 'executionIssues';
}

export function reviewedWeeklyOutcome(row: QualityResult) {
  return row.humanReviews.filter(review => review.outcome).at(-1)?.outcome ?? weeklyOutcome(row);
}
