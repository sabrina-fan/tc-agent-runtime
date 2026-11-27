import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkDocument, ragDocumentSchema } from './rag-document.js';
import type { RagChunkOptions, RagDocument, RagChunkResult } from './rag-document.js';

// 全部是草稿级合成资料，不读取真实课程、模型、数据库或审核资料。
const metadata = {
  tenantId: 'synthetic-tenant', sourceId: 'synthetic-source', version: 'v1',
  title: '合成资料', courseId: 'synthetic-course', courseVersion: 'c1',
  audience: 'teacher' as const, publication: 'draft' as const,
};
const points = (text: string) => Array.from(text);
const size = (text: string) => points(text).length;
function markdown(text: string): RagDocument {
  return { ...metadata, kind: 'markdown', blocks: [{ heading: '练习', locator: 'page:opaque-A/row:opaque-B', text }] };
}
function qa(question: string, answer: string): RagDocument {
  return { ...metadata, kind: 'qa', blocks: [{ heading: '问答', locator: 'row:synthetic-qa', qa: { question, answer } }] };
}
function table(rows: string[][], headers = ['名称', '内容']): RagDocument {
  return { ...metadata, kind: 'table', blocks: [{ heading: '表格', locator: 'sheet:synthetic/rows:opaque', table: { headers, rows } }] };
}
function sourceBody(document: RagDocument, index: number): string {
  const block = document.blocks[index];
  if ('qa' in block) return block.qa.answer;
  if ('table' in block) return block.table.rows.map(row => JSON.stringify(row) + '\n').join('');
  return block.text;
}
function prefixOf(document: RagDocument, index: number): string {
  const block = document.blocks[index];
  const heading = document.title + (block.heading ? '\n' + block.heading : '') + '\n\n';
  if ('qa' in block) return heading + `问题：${block.qa.question}\n答案：`;
  if ('table' in block) return heading + `表头：${JSON.stringify(block.table.headers)}\n`;
  return heading;
}

// 通过公开结果重构每块正文，同时证明所有子块均在其父块内，offset 与实际正文一致。
function verify(result: RagChunkResult): void {
  const { document, options, parents, children } = result;
  assert(parents.length > 0);
  assert(children.length >= parents.length);
  assert.equal(new Set(parents.map(parent => parent.parentId)).size, parents.length);
  assert.equal(new Set(children.map(child => child.childId)).size, children.length);
  document.blocks.forEach((block, blockIndex) => {
    const body = points(sourceBody(document, blockIndex));
    const prefix = prefixOf(document, blockIndex);
    const blockParents = parents.filter(parent => parent.blockIndex === blockIndex);
    let parentEnd = 0;
    let rebuilt = '';
    for (const parent of blockParents) {
      assert.equal(parent.start, parentEnd, '父块之间不能重叠或遗漏');
      assert(parent.end > parent.start);
      assert.equal(parent.locator, block.locator);
      assert.equal(parent.heading, block.heading);
      assert.equal(parent.text, prefix + body.slice(parent.start, parent.end).join(''));
      assert(size(parent.text) <= options.parentChars);
      parentEnd = parent.end;
      rebuilt += body.slice(parent.start, parent.end).join('');
      const siblings = children.filter(child => child.parentId === parent.parentId);
      assert(siblings.length > 0);
      let childEnd = parent.start;
      let childRebuilt = '';
      for (const [index, child] of siblings.entries()) {
        const overlap = document.kind === 'table' ? 0 : options.overlapChars;
        assert.equal(child.start, index === 0 ? parent.start : childEnd - overlap);
        assert(child.end > childEnd, '后续子块必须带来新正文');
        assert(child.start >= parent.start && child.end <= parent.end);
        assert.equal(child.blockIndex, blockIndex);
        assert.equal(child.locator, block.locator);
        assert.equal(child.heading, block.heading);
        assert.equal(child.text, prefix + body.slice(child.start, child.end).join(''));
        assert(size(child.text) <= options.childChars, '完整 embedding text 必须满足硬上限');
        childRebuilt += body.slice(childEnd, child.end).join('');
        childEnd = child.end;
        for (const key of ['tenantId', 'sourceId', 'version', 'courseId', 'audience', 'publication']) {
          assert(!(key in child), '文档元数据不重复写入块');
        }
      }
      assert.equal(childEnd, parent.end);
      assert.equal(childRebuilt, body.slice(parent.start, parent.end).join(''));
    }
    assert.equal(parentEnd, body.length);
    assert.equal(rebuilt, body.join(''), '按父块重构必须无损');
  });
}

test('默认参数为 1200/350/50，长资料与多个 block 无损且互不混合', () => {
  const document = markdown('合成段落：保留空格  和换行。😀\n\n'.repeat(450));
  if (document.kind !== 'markdown') throw new Error('合成输入类型错误');
  document.blocks.push({ heading: '另一小节', locator: 'page:other', text: '另一块正文！'.repeat(300) });
  const original = structuredClone(document);
  const result = chunkDocument(document);
  assert.deepEqual(result.options, { parentChars: 1200, childChars: 350, overlapChars: 50 });
  assert(result.parents.length > 2);
  verify(result);
  assert.deepEqual(document, original, '不能修改输入资料');
  assert.deepEqual(result.document, original);
});

test('优先保留段落、换行、中文句末标点，再处理较低层级分隔符', () => {
  const cases = [
    { text: '甲甲\n\n乙乙\n丙丙。丁丁丁丁丁', end: 4 },
    { text: '甲甲\n乙乙。丙丙丙丙丙丙丙', end: 3 },
    ...['。', '！', '？', '；', '.', '!', '?', ';', '，', '、', ',', ' ', '\t'].map(separator => ({
      text: '甲'.repeat(6) + separator + '乙'.repeat(18), end: 7,
    })),
  ];
  for (const { text, end } of cases) {
    const document = markdown(text);
    const childChars = size(prefixOf(document, 0)) + 10;
    const result = chunkDocument(document, { parentChars: 100, childChars, overlapChars: 0 });
    assert.equal(result.children[0].end, end, `没有按层级切分 ${JSON.stringify(text)}`);
    verify(result);
  }
});

test('无分隔符硬切与精确 overlap 不会截断 emoji 或错用 UTF-16 offset', () => {
  const document = markdown('😀𠮷汉👩‍🔬e\u0301'.repeat(100));
  const prefixSize = size(prefixOf(document, 0));
  const result = chunkDocument(document, { parentChars: prefixSize + 31, childChars: prefixSize + 13, overlapChars: 5 });
  verify(result);
  assert.equal(result.parents[0].end, 31);
  assert.equal(result.children[0].end, 13);
  assert.equal(result.children[1].start, 8);
  for (const chunk of [...result.parents, ...result.children]) {
    assert(!/[\uD800-\uDFFF]/u.test(chunk.text));
  }
});

test('尾部空白、CRLF、段落分隔符和一个字符正文不会被清理', () => {
  for (const text of ['甲', '甲 \r\n\r\n乙\n \n尾  ', '😀', '甲\n\n\n\n乙；\n\n']) {
    const result = chunkDocument(markdown(text), { parentChars: 20, childChars: 15, overlapChars: 1 });
    verify(result);
  }
});

test('多组确定性 Unicode、预算和 overlap 组合都能无损重构', () => {
  const atoms = ['甲', '😀', '\n\n', '。', '！', '？', '；', '\n', ' ', '𠮷', '\r\n', '，'];
  for (let seed = 0; seed < 80; seed++) {
    const text = Array.from({ length: 50 + seed * 3 }, (_, index) => atoms[(index * 7 + seed) % atoms.length]).join('');
    const document = markdown(text);
    const bodyCapacity = 9 + seed % 17;
    const prefixSize = size(prefixOf(document, 0));
    verify(chunkDocument(document, {
      parentChars: prefixSize + bodyCapacity * 3,
      childChars: prefixSize + bodyCapacity,
      overlapChars: seed % Math.max(1, Math.floor(bodyCapacity / 2)),
    }));
  }
});

test('新默认和旧显式配置隔离ID，短QA仍保留完整，长段落保留末尾限制', () => {
  const text = '合成规则与步骤。'.repeat(300) + '仅限当前课程，不可用于其他班期。';
  const doc = markdown(text);
  const current = chunkDocument(doc);
  const legacy = chunkDocument(doc, { parentChars:2000,childChars:600,overlapChars:80 });
  verify(current); verify(legacy);
  const legacyIds = new Set(legacy.children.map(c=>c.childId));
  assert(current.children.every(c=>!legacyIds.has(c.childId)));
  assert(current.parents.at(-1)?.text.endsWith('仅限当前课程，不可用于其他班期。'));
  const short = { ...doc,kind:'qa' as const,blocks:[{heading:'简短问答',locator:'synthetic:qa',qa:{question:'需要准备什么？',answer:'准备昵称与简介，但不能替其他班期确认。'}}] };
  const qa=chunkDocument(short);assert.equal(qa.parents.length,1);assert.equal(qa.children.length,1);
  assert(qa.children[0].text.includes('但不能替其他班期确认。'));
});

test('极端重叠和超量输入在展开前拒绝', () => {
  assert.throws(() => chunkDocument(markdown('甲'.repeat(1800)), { parentChars:2000,childChars:1000,overlapChars:996 }));
  assert.throws(() => chunkDocument(markdown('甲'.repeat(800000))), /DOCUMENT_SIZE_LIMIT/);
});

test('相同资料及有效默认配置生成稳定 ID，不依赖对象键顺序', () => {
  const document = markdown('合成稳定内容。'.repeat(120));
  const first = chunkDocument(document);
  assert.deepEqual(first, chunkDocument(structuredClone(document)));
  assert.deepEqual(first, chunkDocument(document, { childChars: 350, overlapChars: 50, parentChars: 1200 }));
  const reordered = Object.fromEntries(Object.entries(document).reverse()) as RagDocument;
  assert.deepEqual(first, chunkDocument(reordered));
});

test('租户、来源、文档/课程版本、受众、发布状态、标题及正文变化均隔离 ID', () => {
  const document = markdown('合成稳定内容。'.repeat(120));
  const baseline = chunkDocument(document);
  const oldIds = new Set([...baseline.parents.map(p => p.parentId), ...baseline.children.map(c => c.childId)]);
  const changes = {
    tenantId: 'another-tenant', sourceId: 'another-source', version: 'v2', courseId: 'another-course',
    courseVersion: 'c2', audience: 'student', publication: 'withdrawn', title: '另一个合成标题',
  };
  for (const [key, value] of Object.entries(changes)) {
    const result = chunkDocument({ ...document, [key]: value } as RagDocument);
    for (const id of [...result.parents.map(p => p.parentId), ...result.children.map(c => c.childId)]) {
      assert(!oldIds.has(id), `${key} 改变后 ID 不能撞`);
    }
  }
  const changed = markdown('修改一字。' + '合成稳定内容。'.repeat(120));
  assert.notEqual(chunkDocument(changed).children[0].childId, baseline.children[0].childId);
  for (const options of [{ parentChars: 1900 }, { childChars: 590 }, { overlapChars: 79 }]) {
    const result = chunkDocument(document, options);
    assert(result.parents.every(parent => !oldIds.has(parent.parentId)));
    assert(result.children.every(child => !oldIds.has(child.childId)));
  }
});

test('同一资料内重复的 block 也不会撞 ID，定位与小节变化参与身份', () => {
  const document = markdown('重复正文');
  if (document.kind !== 'markdown') throw new Error('合成输入类型错误');
  document.blocks.push({ ...document.blocks[0] });
  const result = chunkDocument(document);
  verify(result);
  assert.notEqual(result.parents[0].parentId, result.parents[1].parentId);
  const changed = structuredClone(document);
  changed.blocks[1].locator = 'opaque:new-row';
  assert.notEqual(chunkDocument(changed).parents[1].parentId, result.parents[1].parentId);
  changed.blocks[1].heading = '不同标题';
  assert.notEqual(chunkDocument(changed).children[1].childId, result.children[1].childId);
});

test('短 QA 即使含标点和换行也保持一问一答原子，前缀刚好到预算仍可用', () => {
  const document = qa('合成练习怎么做？', '先观察。\n再练习！😀');
  const childChars = size(prefixOf(document, 0)) + size(sourceBody(document, 0));
  const result = chunkDocument(document, { parentChars: childChars, childChars, overlapChars: 0 });
  assert.equal(result.parents.length, 1);
  assert.equal(result.children.length, 1);
  assert.equal(result.children[0].text, prefixOf(document, 0) + sourceBody(document, 0));
  verify(result);
});

test('长 QA 只切答案，每个父子块完整重复问题且计入上限', () => {
  const document = qa('这是合成问题😀？\n请分步说明。', '这是合成答案。先做一遍！再观察？\n\n'.repeat(70));
  const prefixSize = size(prefixOf(document, 0));
  const result = chunkDocument(document, { parentChars: prefixSize + 140, childChars: prefixSize + 45, overlapChars: 8 });
  assert(result.parents.length > 1);
  assert(result.children.length > result.parents.length);
  verify(result);
});

test('QA 问题及表头即使不改变分块边界也必须改变 ID', () => {
  const firstQa = chunkDocument(qa('合成问题甲？', '相同合成答案'));
  const secondQa = chunkDocument(qa('合成问题乙？', '相同合成答案'));
  assert.equal(firstQa.children[0].end, secondQa.children[0].end);
  assert.notEqual(firstQa.parents[0].parentId, secondQa.parents[0].parentId);
  assert.notEqual(firstQa.children[0].childId, secondQa.children[0].childId);
  const firstTable = chunkDocument(table([['甲', '乙']], ['列甲', '列乙']));
  const secondTable = chunkDocument(table([['甲', '乙']], ['列丙', '列丁']));
  assert.equal(firstTable.children[0].end, secondTable.children[0].end);
  assert.notEqual(firstTable.children[0].childId, secondTable.children[0].childId);
});

test('标题、问题过长和 overlap 吃掉正文预算时明确拒绝，不循环或悄悄降 overlap', () => {
  const document = qa('合成问题'.repeat(30), '答'.repeat(100));
  assert.throws(() => chunkDocument(document, { parentChars: 200, childChars: 80, overlapChars: 5 }), /PREFIX_TOO_LARGE/);
  const markdownDocument = markdown('甲'.repeat(100));
  const childChars = size(prefixOf(markdownDocument, 0)) + 5;
  assert.throws(() => chunkDocument(markdownDocument, { parentChars: 200, childChars, overlapChars: 5 }), /OVERLAP_EXCEEDS_BODY_BUDGET/);
  const titled = { ...markdown('正文'), title: '标题'.repeat(30) };
  assert.throws(() => chunkDocument(titled, { parentChars: 90, childChars: 60, overlapChars: 0 }), /PREFIX_TOO_LARGE/);
});

test('表格按完整行装箱，每块重复表头，空格换行分隔符及空单元格不破坏列关系', () => {
  const rows = Array.from({ length: 35 }, (_, index) => [`合成😀${index}`, index % 2 ? '' : '甲|乙\n丙\t"丁"\\尾']);
  const document = table(rows);
  const result = chunkDocument(document, { parentChars: 150, childChars: 90, overlapChars: 10 });
  assert(result.parents.length > 1);
  verify(result);
  const restored: string[][] = [];
  for (const child of result.children) {
    const body = child.text.slice(prefixOf(document, 0).length);
    restored.push(...body.trimEnd().split('\n').map(line => JSON.parse(line) as string[]));
  }
  assert.deepEqual(restored, rows);
});

test('超长表格单元格或多个单元格合计超限时明确报出行，不能截断或丢弃', () => {
  for (const rows of [[['甲'.repeat(100), '乙']], [['甲'.repeat(25), '乙'.repeat(25)]]]) {
    assert.throws(() => chunkDocument(table(rows), { parentChars: 200, childChars: 70, overlapChars: 0 }), /TABLE_ROW_TOO_LARGE: 块 0 行 0/);
  }
  assert.throws(() => chunkDocument(table([['甲', '乙']], ['表头'.repeat(400), '内容'])), /PREFIX_TOO_LARGE/);
});

test('表格一行恰好满足完整 text 上限时保留为一个块', () => {
  const document = table([['😀', '甲\n乙']]);
  const childChars = size(prefixOf(document, 0)) + size(sourceBody(document, 0));
  const result = chunkDocument(document, { parentChars: childChars, childChars, overlapChars: 0 });
  assert.equal(result.children.length, 1);
  assert.equal(size(result.children[0].text), childChars);
  verify(result);
});

test('schema 拒绝缺失身份、定位、非法 kind 混装和不一致表格；入口同样校验', () => {
  const base = markdown('合成正文');
  const invalid: unknown[] = [
    null, {}, { ...base, extra: true }, { ...base, kind: 'html' },
    ...['tenantId', 'sourceId', 'version', 'title', 'courseId', 'courseVersion'].map(key => ({ ...base, [key]: ' ' })),
    { ...base, audience: 'all' }, { ...base, publication: 'published' }, { ...base, blocks: [] },
    { ...base, blocks: [{ heading: '', text: '甲' }] },
    { ...base, blocks: [{ heading: '', text: '甲', locator: '' }] },
    { ...base, blocks: [{ heading: '', text: '甲', locator: { page: 1 } }] },
    { ...base, blocks: [{ text: '甲', locator: 'row:x' }] },
    { ...base, blocks: [{ heading: '', text: ' \n', locator: 'row:x' }] },
    { ...base, blocks: [{ heading: '', text: '\uD800', locator: 'row:x' }] },
    { ...base, kind: 'qa' }, { ...base, kind: 'table' },
    { ...base, blocks: [{ heading: '', locator: 'x', text: '甲', qa: { question: '问', answer: '答' } }] },
    { ...qa('问', '答'), blocks: [{ heading: '', locator: 'x', qa: { question: '问', answer: '' } }] },
    table([['甲']]), table([['甲', '乙', '丙']]), table([]), table([[]], []), table([['甲', '乙']], ['', '内容']),
  ];
  for (const input of invalid) {
    assert.equal(ragDocumentSchema.safeParse(input).success, false, JSON.stringify(input));
    assert.throws(() => chunkDocument(input as RagDocument));
  }
});

test('schema 保留不透明定位与原文，publication 无默认审核、也无发布行为', () => {
  const document = markdown('  合成正文😀\r\n尾部  ');
  document.blocks[0].locator = ' page=raw?row=不透明:#😀 ';
  assert.deepEqual(ragDocumentSchema.parse(document), document);
  const { publication: _publication, ...missingPublication } = document;
  assert.equal(ragDocumentSchema.safeParse(missingPublication).success, false);
  for (const publication of ['draft', 'approved', 'withdrawn'] as const) {
    // 仅检查枚举行为，仍是合成输入，不标记为真实已审核资料。
    const result = chunkDocument({ ...document, publication });
    assert.equal(result.document.publication, publication);
    verify(result);
  }
});

function linkDocument(): Extract<RagDocument, { kind: 'link' }> {
  return { ...metadata, kind:'link', link:{label:'合成练习分享',url:'https://synthetic.feishu.cn:443/docx/Synthetic%2fOnly?view=ReadOnly&name=%E5%90%88%E6%88%90',shareApproved:true,verification:'unverified'},
    blocks:[{heading:'适用范围',locator:'synthetic:link:1',text:'如何完成合成练习？适用于合成课程的练习说明，不包含链接正文。'.repeat(100)}] };
}

test('link 复用 markdown blocks 和 1200/350/50 分块，原 URL 仅保留元数据而不进入 embedding', () => {
  const document = linkDocument();
  document.blocks.push({heading:'另一描述',locator:'synthetic:link:2',text:'另一个适用问题与标题。'});
  const result = chunkDocument(document);
  verify(result);
  assert.deepEqual(result.options,{parentChars:1200,childChars:350,overlapChars:50});
  assert(result.parents.length > 1 && result.children.length > result.parents.length);
  assert.deepEqual(result.document,document);
  assert.deepEqual(chunkDocument(structuredClone(document)),result);
  const equivalent = chunkDocument({...metadata,kind:'markdown',blocks:document.blocks});
  assert.deepEqual(result.children.map(child=>child.text),equivalent.children.map(child=>child.text));
  for (const chunk of [...result.parents,...result.children]) {
    assert(!chunk.text.includes(document.link.url));
    assert(!/https?:|feishu\.cn|kdocs\.cn/i.test(chunk.text));
    assert(!('link' in chunk));
  }
  const changed = chunkDocument({...document,link:{...document.link,url:'https://synthetic.feishu.cn/docx/OtherSynthetic'}});
  assert.notEqual(changed.children[0].childId,result.children[0].childId);
  assert.deepEqual(changed.children.map(child=>child.text),result.children.map(child=>child.text));
});

test('link URL 严格限制分享主机和 HTTPS，保留大小写、显式 443、路径与查询的原始字符串', () => {
  const document = linkDocument();
  const prefix = 'https://www.kdocs.cn/l/';
  for (const url of [document.link.url,'HTTPS://SYNTHETIC.Feishu.cn/docx/Raw%2fCase?view=1&view=2','https://a.b.feishu.cn/docx/Synthetic','https://www.kdocs.cn:443/l/Synthetic',prefix+'x'.repeat(500-prefix.length)]) {
    const parsed = ragDocumentSchema.parse({...document,link:{...document.link,url}});
    assert.equal(parsed.kind,'link');
    if (parsed.kind === 'link') assert.equal(parsed.link.url,url);
  }
  const invalid = [
    '', 'https://feishu.cn/docx/x', 'http://synthetic.feishu.cn/docx/x', 'ftp://synthetic.feishu.cn/x',
    '//synthetic.feishu.cn/x', 'https:synthetic.feishu.cn/x', 'https:///synthetic.feishu.cn/x',
    'https://www.kdocs.cn.evil.invalid/x','https://synthetic.feishu.cn.evil.invalid/x','https://evilfeishu.cn/x',
    'https://kdocs.cn/x','https://a.kdocs.cn/x','https://www.kdocs.cn./x','https://a.feishu.cn./x',
    'https://user@a.feishu.cn/x','https://user:pass@a.feishu.cn/x','https://@a.feishu.cn/x',
    'https://a.feishu.cn:80/x','https://a.feishu.cn:444/x','https://a.feishu.cn:0443/x','https://a.feishu.cn:/x',
    'https://a.feishu.cn/x#part','https://a.feishu.cn/x#', 'https://a.feishu.cn/x y',
    ' https://a.feishu.cn/x','https://a.feishu.cn/x\n','https://a.fei\tshu.cn/x',
    'https://a.feishu.cn/x\u0000','https://a.feishu.cn/x\u007f','https://a.feishu.cn/x\u200b',
    'https://a.feishu.cn/x%0A','https://a.feishu.cn/x%20','https://a.feishu.cn/x%5cfoo','https://a.feishu.cn/%zz',
    'https://a.feishu.cn\\evil.invalid/x','https://evil.invalid\\@a.feishu.cn/x',
    'https://localhost/x','https://127.0.0.1/x','https://2130706433/x','https://[::1]/x',
    'https://%61.feishu.cn/x','https://a..feishu.cn/x','https://-a.feishu.cn/x',
    prefix+'x'.repeat(501-prefix.length),
    ...['token','access_token','tenant_access_token','auth','authorization','signature','sig','X-Amz-Signature','X-Goog-Credential','api_key','access-key','ticket','password','jwt','%74oken'].map(key=>`https://a.feishu.cn/x?${key}=synthetic`),
  ];
  for (const url of invalid) {
    assert.equal(ragDocumentSchema.safeParse({...document,link:{...document.link,url}}).success,false,JSON.stringify(url));
  }
});

test('link 元数据必填严格校验，拒绝 URL 混入标题、heading 或 text，其他 kind 不受影响', () => {
  const document = linkDocument();
  for (const link of [undefined,{}, {...document.link,label:''},{...document.link,label:' '},{...document.link,label:'甲'.repeat(101)},
    {...document.link,url:undefined},{...document.link,shareApproved:undefined},{...document.link,shareApproved:'true'},
    {...document.link,verification:undefined},{...document.link,verification:'trusted'},{...document.link,extra:true}]) {
    assert.equal(ragDocumentSchema.safeParse({...document,link}).success,false);
  }
  for (const verification of ['unverified','verified'] as const) {
    assert(ragDocumentSchema.safeParse({...document,link:{...document.link,label:'甲'.repeat(100),verification,shareApproved:false}}).success);
  }
  for (const url of [document.link.url,'http://example.invalid/body','//example.invalid/body','www.example.invalid/body','synthetic.feishu.cn/docx/x']) {
    for (const raw of [{...document,title:url}, {...document,blocks:[{...document.blocks[0],heading:url}]}, {...document,blocks:[{...document.blocks[0],text:'描述 '+url}]}]) {
      assert.equal(ragDocumentSchema.safeParse(raw).success,false);
      assert.throws(()=>chunkDocument(raw));
    }
  }
  assert(ragDocumentSchema.safeParse(markdown('原有 kind 的 URL 文本 https://example.invalid 保持兼容')).success);
  assert.equal(ragDocumentSchema.safeParse({...document,blocks:[{heading:'',locator:'x',qa:{question:'问',answer:'答'}}]}).success,false);
  assert.equal(ragDocumentSchema.safeParse({...document,blocks:[{heading:'',locator:'x',text:'描述',table:{headers:['列'],rows:[['行']]}}]}).success,false);
});

test('拒绝非法大小、非整数、错误参数和超出 child 的 overlap', () => {
  const invalid: unknown[] = [
    { parentChars: 0 }, { childChars: -1 }, { overlapChars: -1 }, { childChars: 1.5 },
    { parentChars: NaN }, { childChars: Infinity }, { parentChars: Number.MAX_SAFE_INTEGER + 1 },
    { parentChars: 100, childChars: 101 }, { childChars: 80, overlapChars: 80 },
    { overlapChars: '10' }, { unknown: 1 }, null,
  ];
  for (const options of invalid) assert.throws(() => chunkDocument(markdown('甲'), options as RagChunkOptions));
});
