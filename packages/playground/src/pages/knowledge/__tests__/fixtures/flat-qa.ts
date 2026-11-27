import type { FlatQaHistory, FlatQaItem, FlatQaList } from '../../../../../../../scrm/runtime/src/flat-qa-contract';

export const flatQuestion: FlatQaItem = {
  id: 'a'.repeat(64),
  question: '如何找回登录账号？',
  answers: [
    { id: 'A1', text: '<b>通过绑定手机找回</b>' },
    { id: 'A2', text: '联系服务人员核对账号。' },
  ],
  issues: ['missing_teacher_answer', 'review_suggestion'],
  revision: 3,
  status: 'draft',
};

export const savedFlatQuestion: FlatQaItem = {
  ...flatQuestion,
  question: '如何找回账号？',
  answers: [...flatQuestion.answers, { id: 'A3', text: '也可以使用绑定邮箱找回。' }],
  revision: 4,
};

export const flatList: FlatQaList = {
  total: 11,
  page: 1,
  pageSize: 10,
  items: [flatQuestion],
  counts: { questions: 11, answers: 19, flagged: 2, missingAnswers: 1 },
};

export const emptyFlatList: FlatQaList = {
  total: 0,
  page: 1,
  pageSize: 10,
  items: [],
  counts: { questions: 0, answers: 0, flagged: 0, missingAnswers: 0 },
};

export const flatHistory: FlatQaHistory = {
  items: [flatQuestion],
  audit: [{ revision: 3, action: 'edit', actor: '本地操作者', createdAt: '2026-11-12T08:00:00Z', noteHash: null }],
};

export const latestFlatHistory: FlatQaHistory = {
  items: [savedFlatQuestion, flatQuestion],
  audit: [...flatHistory.audit, { ...flatHistory.audit[0], revision: 4 }],
};
