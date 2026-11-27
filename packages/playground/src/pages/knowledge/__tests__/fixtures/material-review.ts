import type {
  KnowledgeHistory,
  KnowledgeItem,
  KnowledgeList,
} from '../../../../../../../scrm/runtime/src/knowledge-contract';
import type { listReviewMaterials } from '../../../../../../../scrm/runtime/src/rag-material-review';
import type { RagOverview } from '../../scrm-rag';

export const guide: ReturnType<typeof listReviewMaterials>['items'][number] = {
  id: 'g',
  kind: 'guide',
  title: '操作教程',
  lessonLabel: 'W0',
  text: 'video.mp4',
  answer: '',
  internalNotes: '',
  material: '',
  supplement: '',
  urls: ['https://drive.weixin.qq.com/s?k=SyntheticOnly'],
  issues: [],
  source: { file: '合成表.xlsx', sheet: '第0周', titleCell: 'B2', targetCell: 'C2' },
  publication: '未发布',
  verification: '待核验',
};
export const qa: ReturnType<typeof listReviewMaterials>['items'][number] = {
  ...guide,
  id: 'q',
  kind: 'qa',
  title: '为什么不能登录',
  answer: '<script>禁止执行</script>老师原答',
  internalNotes: '内部说明',
  material: '参考资料',
  supplement: '补充原文',
  urls: [],
  issues: ['missing_teacher_answer'],
  source: { ...guide.source, questionCell: 'D3', teacherAnswerCell: 'F3' },
};
export const draftQa: KnowledgeItem = {
  ...qa,
  id: '问答/中文 ID',
  kind: 'qa',
  revision: 2,
  status: 'draft',
  activeRevision: 1,
  publication: '草稿（旧版本仍生效）',
};
export const importedQa: KnowledgeItem = {
  ...draftQa,
  id: 'imported-qa-4762',
  title: '合成导入多答案问题',
  answer: '',
  revision: 1,
  activeRevision: undefined,
  publication: '草稿',
  domain: 'course-support',
  answerSelectionRequired: true,
  internalNotes: '',
  supplement: '',
  source: { file: '合成原始QA.xlsx', sheet: '旧课表', sheetId: 'sheet-legacy', row: 12, questionCell: 'B12' },
  answerVariants: [
    { label: 'A1', column: 'C', cell: 'C12', text: '<b>原始答案，不默认采用</b>', role: 'original_answer' },
    { label: '审核版', column: 'D', cell: 'D12', text: '修改建议，不是人工审核状态', role: 'review_suggestion' },
    { label: 'A3', column: 'E', cell: 'E12', text: '', role: 'answer_variant' },
  ],
  unknownFields: [{ column: 'F', cell: 'F12', text: '无表头原文', role: 'unlabeled_source_field' }],
};
export const approvedSalesQa: KnowledgeItem = {
  ...importedQa,
  domain: 'sales-conversion',
  answer: '人工编写的销转答复',
  status: 'approved',
};
export const managedOverview: RagOverview = {
  mode: 'local-rag-development',
  configured: true,
  publication: { draft: 4762, approved: 0, published: 0, withdrawn: 0 },
  prepared: { guides: 3, teacherQa: 77, modelTestQuestions: 12, validTeacherAnswers: 70, missingTeacherAnswers: 7 },
  managed: {
    total: 4842,
    guides: 3,
    teacherQa: 4839,
    draft: 4762,
    approved: 77,
    published: 0,
    withdrawn: 0,
    active: 0,
    qaWithSelectedAnswer: 77,
    qaWithoutSelectedAnswer: 4762,
    answerVariantRecords: 4762,
    courseSupport: 4500,
    salesConversion: 339,
    unclassified: 0,
  },
  scopeLabel: '当前课程资料',
  limits: { parentChars: 1200, childChars: 350, overlapChars: 50 },
  warnings: [],
};
export const unifiedOverview:RagOverview={
 ...managedOverview,unifiedStatus:'available',
 unified:{engine:'unified-four-source-v1',ready:true,snapshotId:'a'.repeat(64),status:'active',documents:10,chunks:22,vectors:22,
 sources:[
  {key:'business-qa',documents:4,chunks:8,vectors:8,ready:true},
  {key:'coach-cases',documents:3,chunks:7,vectors:7,ready:true},
  {key:'operation-guides',documents:2,chunks:2,vectors:2,ready:true},
  {key:'business-docs',documents:1,chunks:5,vectors:5,ready:true},
 ]},
};
export const draftGuide: KnowledgeItem = {
  ...guide,
  kind: 'guide',
  revision: 1,
  status: 'draft',
  urls: [guide.urls[0], 'https://drive.weixin.qq.com/s?k=SyntheticSecond'],
};
export const approvedQa: KnowledgeItem = { ...draftQa, status: 'approved', publication: '已人工确认，待发布' };
export const savedQa: KnowledgeItem = { ...draftQa, title: '修订后的问题', answer: '修订后的老师答', revision: 3 };
export const knowledgeHistory: KnowledgeHistory = {
  items: [{ ...draftQa, revision: 1, status: 'published', answer: '<b>第一版老师原答</b>' }, draftQa],
  audit: [
    {
      action: 'publish',
      revision: 1,
      actor: 'local-reviewer',
      createdAt: '2026-11-12T01:00:00Z',
      status: 'published',
      usage: { model: 'qwen3.7-text-embedding', embeddingCalls: 1, embeddedTexts: 2, totalTokens: 30 },
    },
  ],
};
export function knowledgeMaterials(item: KnowledgeItem): KnowledgeList {
  return { total: 1, page: 1, pageSize: 10, items: [item], warning: '' };
}

export function materials(
  items: ReturnType<typeof listReviewMaterials>['items'],
  total = items.length,
  page = 1,
  pageSize = 10,
): ReturnType<typeof listReviewMaterials> {
  return {
    mode: 'review-only',
    total,
    page,
    pageSize,
    items,
    counts: { guides: 1, teacherQa: 1 },
    warning: '只读审核，不是已发布知识。',
  };
}

export function paginatedMaterials(request: Request, total = 95): ReturnType<typeof listReviewMaterials> {
  const params = new URL(request.url).searchParams;
  const page = Number(params.get('page') || 1);
  const pageSize = Number(params.get('pageSize') || 10);
  const item = params.get('kind') === 'qa' ? qa : guide;
  const offset = (page - 1) * pageSize;
  const items = Array.from({ length: Math.max(0, Math.min(pageSize, total - offset)) }, (_, index) => ({
    ...item,
    id: `${item.id}-${offset + index + 1}`,
    title: `${item.title}${offset + index + 1}`,
  }));
  return materials(items, total, page, pageSize);
}
