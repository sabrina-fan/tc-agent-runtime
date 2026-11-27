import type {
  KnowledgeComparisonGroup,
  KnowledgeComparisonList,
  KnowledgeItem,
} from '../../../../../../../scrm/runtime/src/knowledge-contract';
import { importedQa } from './material-review';

export const firstSource: KnowledgeItem = {
  ...importedQa,
  id: 'comparison/来源 A',
  title: '<b>怎样查看课程资料？</b>',
  source: { ...importedQa.source, file: 'D:/synthetic-only/课程甲.xlsx' },
};
export const secondSource: KnowledgeItem = {
  ...firstSource,
  id: 'comparison/来源 B',
  revision: 3,
  status: 'approved',
  activeRevision: 2,
  domain: 'sales-conversion',
  answer: '另一来源的正式答案',
  source: { file: 'D:\\synthetic-only\\课程乙.xlsx', sheet: '答疑乙', row: 28, questionCell: 'B28' },
  answerVariants: [{ label: '另一原答', column: 'C', cell: 'C28', text: '另一来源原答', role: 'original_answer' }],
};
export const comparisonGroup: KnowledgeComparisonGroup = {
  id: 'a'.repeat(64),
  question: firstSource.title,
  sourceCount: 2,
  answerState: 'different',
  missingFinalAnswers: 1,
  domains: ['course-support', 'sales-conversion'],
  contextWarning: true,
  reviewReasons: ['answer-different', 'review-notes', 'scope-uncertain'],
  items: [firstSource, secondSource],
};
export const otherGroup: KnowledgeComparisonGroup = {
  id: 'b'.repeat(64),
  question: '第二个同题问题',
  sourceCount: 1,
  answerState: 'missing',
  missingFinalAnswers: 1,
  domains: ['unclassified'],
  contextWarning: false,
  reviewReasons: ['missing-answer'],
  items: [{ ...firstSource, id: 'comparison/来源 C', title: '第二个同题问题', answerVariants: [] }],
};
export const sameGroup: KnowledgeComparisonGroup = {
  ...otherGroup,
  id: 'c'.repeat(64),
  question: '同文问题',
  answerState: 'same',
  reviewReasons: ['review-notes'],
  items: [{ ...otherGroup.items[0], id: 'same-source', title: '同文问题', answer: '同文答案', internalNotes: '需核对附注' }],
  missingFinalAnswers: 0,
};
export const recommendedSource: KnowledgeItem = {
  ...firstSource,
  id: 'recommended-audit-source',
  title: '如何查看配套练习？',
  lessonLabel: '进阶系列第4–32课',
  source: { file: 'D:/synthetic-only/综合核对.xlsx', sheet: '核对大范围', row: 9 },
  answerVariants: [{ label: '原始答案', column: 'C', cell: 'C9', text: '候选原文\n  保留缩进 <b>仅供核对</b>', role: 'original_answer' }],
  internalNotes: '',
  issues: [],
};
export const recommendedGroup: KnowledgeComparisonGroup = {
  id: 'd'.repeat(64),
  question: recommendedSource.title,
  sourceCount: 2,
  answerState: 'same',
  missingFinalAnswers: 2,
  domains: ['course-support'],
  contextWarning: true,
  reviewReasons: [],
  scopeRecommendation: {
    preferredSourceId: recommendedSource.id,
    relatedSourceIds: ['narrow-source'],
    courseRange: '进阶系列第4–32课',
    answer: '候选原文\n  保留缩进 <b>仅供核对</b>',
    reason: '同一资料族原答一致，唯一最大课程范围严格包含另一来源。',
  },
  items: [
    { ...recommendedSource, id: 'narrow-source', lessonLabel: '进阶系列第8–12课', source: { file: 'D:/synthetic-only/练习来源.xlsx', sheet: '小范围', row: 3 } },
    recommendedSource,
  ],
};
export const comparisonList: KnowledgeComparisonList = {
  groups: [comparisonGroup, otherGroup, sameGroup].map(group => ({
    id: group.id,
    question: group.question,
    sourceCount: group.sourceCount,
    answerState: group.answerState,
    missingFinalAnswers: group.missingFinalAnswers,
    domains: group.domains,
    contextWarning: group.contextWarning,
    reviewReasons: group.reviewReasons,
  })),
  availableContainedGroups: 1,
  totalGroups: 3,
  sourceRecords: 4,
  page: 1,
  pageSize: 10,
};
export function filteredComparisonList(request: Request): KnowledgeComparisonList {
  const reviewFilter = new URL(request.url).searchParams.get('reviewFilter') || 'needs-review';
  const { items: _items, ...recommendationSummary } = recommendedGroup;
  const groups = [...comparisonList.groups, recommendationSummary].filter(group =>
    reviewFilter === 'all' ||
    (reviewFilter === 'contained-same'
      ? group.scopeRecommendation !== undefined
      : reviewFilter === 'needs-review'
        ? group.reviewReasons.length > 0
        : group.reviewReasons.some(reason => reason === reviewFilter)),
  );
  return { ...comparisonList, groups, totalGroups: groups.length, sourceRecords: groups.reduce((count, group) => count + group.sourceCount, 0) };
}
export function comparisonPage(request: Request): KnowledgeComparisonList {
  const params = new URL(request.url).searchParams;
  const page = Number(params.get('page') || 1);
  return { ...comparisonList, page, totalGroups: 11, groups: page === 1 ? comparisonList.groups : [] };
}
