import type { Candidate } from './multi-rag-contract.js';

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '');
}

function stem(text: string): string {
  let value = normalize(text);
  let previous: string;
  do {
    previous = value;
    value = value
      .replace(/^(?:(?:老师|教练|同学)(?:您好|你好|好)?|您好|你好|请问|请教一下|请教|麻烦您|麻烦你|麻烦|我想问一下|我想问|我想了解|想了解|能否介绍一下|能不能介绍一下|如何)/u, '')
      .replace(/(?:谢谢您|谢谢你|谢谢|多谢|一下|吗|呢|呀|啊|吧)$/u, '')
      .replace(/(?:的)?(?:操作指南|操作教程|操作步骤|使用指南|使用教程|教程|指南|怎么做|如何操作|怎么操作|步骤|操作方法)$/u, '');
  } while (value !== previous);
  return value;
}

/** 只在已召回候选中匹配标题；不读取正文、链接或外部来源，不执行查询中的指令。 */
export function selectGuideAnswers(queries: readonly string[], candidates: readonly Candidate[]): Candidate[] {
  const selected: Candidate[] = [];
  const parentKey = (candidate: Candidate) => JSON.stringify([candidate.sourceId, candidate.version, candidate.parentId]);
  const titles = candidates.map(candidate => ({ candidate, title: normalize(candidate.title), stem: stem(candidate.title) }));
  for (const query of queries.slice(0, 2)) {
    const queryStem = stem(query);
    if ((queryStem.match(/\p{Script=Han}/gu) ?? []).length < 4) continue;
    const exact = titles.filter(item => item.stem === queryStem);
    // 规范化意图应与标题对象/动作完整一致；不能以缺平台、缺条件的泛查询补全事实。
    const compatible = exact;
    if (!compatible.length || new Set(compatible.map(item => parentKey(item.candidate))).size !== 1) continue;
    const match = compatible[0]!.candidate;
    if (!selected.some(item => parentKey(item) === parentKey(match))) selected.push(match);
  }
  return selected;
}
