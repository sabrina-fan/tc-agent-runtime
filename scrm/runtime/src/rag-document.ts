import { createHash } from 'node:crypto';
import { z } from 'zod';

// 不修剪、不做 Unicode 或换行归一化；拒绝孤立代理项，避免 UTF-8 哈希丢失信息。
const unicodeString = z.string().refine(value => !/[\uD800-\uDFFF]/u.test(value), '不能包含孤立 Unicode 代理项');
const nonBlank = unicodeString.refine(value => value.trim().length > 0, '不能为空白');
const blockFields = { heading: unicodeString, locator: nonBlank };
const documentFields = {
  tenantId: nonBlank,
  sourceId: nonBlank,
  version: nonBlank,
  title: nonBlank,
  courseId: nonBlank,
  courseVersion: nonBlank,
  audience: z.enum(['teacher', 'student']),
  publication: z.enum(['draft', 'approved', 'withdrawn']),
};
const tableSchema = z.object({
  headers: z.array(nonBlank).min(1),
  rows: z.array(z.array(unicodeString).min(1)).min(1),
}).strict().superRefine((table, context) => {
  table.rows.forEach((row, index) => {
    if (row.length !== table.headers.length) {
      context.addIssue({ code: 'custom', path: ['rows', index], message: '行单元格数必须与表头一致' });
    }
  });
});

// 仅校验字符串，不访问链接；先检查原始 authority，避免 URL 解析器修复反斜杠、端口或主机。
function isDocumentShareUrl(value: string): boolean {
  if (/[\s\p{Cc}\p{Cf}\\#]/u.test(value)) return false;
  const authority = /^https:\/\/([^/?#]+)(?:[/?]|$)/i.exec(value)?.[1];
  if (!authority || (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+feishu\.cn(?::443)?$/i.test(authority)
    && !/^www\.kdocs\.cn(?::443)?$/i.test(authority) && !/^drive\.weixin\.qq\.com(?::443)?$/i.test(authority))) return false;
  try {
    const decoded = decodeURIComponent(value);
    if (/[\s\p{Cc}\p{Cf}\\]/u.test(decoded)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.hash && (!url.port || url.port === '443')
      && [...url.searchParams.keys()].every(key => !/(?:token|auth|sig|credential|secret|password|ticket|jwt|apikey|accesskey)/i.test(key.replace(/[^a-z0-9]/gi, '')));
  } catch { return false; }
}
export const ragLinkSchema = z.object({
  label: nonBlank.pipe(z.string().max(100)),
  url: unicodeString.pipe(z.string().max(500)).refine(isDocumentShareUrl, '必须是无凭证参数的 HTTPS 文档分享链接'),
  shareApproved: z.boolean(),
  verification: z.enum(['unverified', 'verified']),
}).strict();
export type RagLink = z.infer<typeof ragLinkSchema>;
// link 的所有 embedding 输入（包括前缀）都不能含 URL；locator 和 link 只保留在元数据。
export const containsUrl = (value: string) => /(?:[a-z][a-z0-9+.-]*:\/|\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\b|[\/?#]))/iu.test(value);
const noUrl = (value: string) => !containsUrl(value);
const linkText = nonBlank.refine(noUrl, '链接文档的 embedding 文本不能包含 URL');

// kind 在文档级区分；不接受冗余 text 或其他 kind 的负载，防止两份正文不一致。
export const ragDocumentSchema = z.discriminatedUnion('kind', [
  z.object({
    ...documentFields,
    kind: z.literal('markdown'),
    blocks: z.array(z.object({ ...blockFields, text: nonBlank }).strict()).min(1),
  }).strict(),
  z.object({
    ...documentFields,
    title: linkText,
    kind: z.literal('link'),
    blocks: z.array(z.object({ ...blockFields, heading: unicodeString.refine(noUrl, '链接文档的 heading 不能包含 URL'), text: linkText }).strict()).min(1),
    link: ragLinkSchema,
  }).strict(),
  z.object({
    ...documentFields,
    kind: z.literal('qa'),
    blocks: z.array(z.object({
      ...blockFields,
      qa: z.object({ question: nonBlank, answer: nonBlank }).strict(),
    }).strict()).min(1),
  }).strict(),
  z.object({
    ...documentFields,
    kind: z.literal('table'),
    blocks: z.array(z.object({ ...blockFields, table: tableSchema }).strict()).min(1),
  }).strict(),
]);
export type RagDocument = z.infer<typeof ragDocumentSchema>;

// 初始工程参数，不代表检索效果已实测最优。所有长度均按 Unicode code point 计。
const optionsSchema = z.object({
  parentChars: z.number().int().min(1).max(8000).default(1200),
  childChars: z.number().int().min(1).max(2000).default(350),
  overlapChars: z.number().int().min(0).max(400).default(50),
}).strict().superRefine((options, context) => {
  if (options.childChars > options.parentChars) {
    context.addIssue({ code: 'custom', path: ['childChars'], message: 'childChars 不能大于 parentChars' });
  }
  if (options.overlapChars > options.childChars / 2) {
    context.addIssue({ code: 'custom', path: ['overlapChars'], message: 'overlapChars 不能超过 childChars 一半' });
  }
  if (options.overlapChars >= options.childChars) {
    context.addIssue({ code: 'custom', path: ['overlapChars'], message: 'overlapChars 必须小于 childChars' });
  }
});
export type RagChunkOptions = z.input<typeof optionsSchema>;

type Range = { start: number; end: number };
export type RagParentChunk = Range & {
  parentId: string;
  blockIndex: number;
  text: string;
  locator: string;
  heading: string;
};
export type RagChildChunk = RagParentChunk & { childId: string };
export type RagChunkResult = {
  document: RagDocument;
  options: z.output<typeof optionsSchema>;
  parents: RagParentChunk[];
  children: RagChildChunk[];
};

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const length = (text: string) => Array.from(text).length;
const separators = [['\n\n'], ['\n'], ['。', '！', '？', '；'], ['.', '!', '?', ';'], ['，', '、', ',', ' ', '\t']];

// 仅在预算窗口内按层级递归寻找最后一个分隔符，分隔符归前块，不丢字符。
function cutAt(points: string[], start: number, end: number, minimum: number, level = 0): number {
  if (level === separators.length) return end;
  for (let boundary = end; boundary >= minimum; boundary--) {
    for (const separator of separators[level]) {
      const size = separator.length;
      if (boundary - size >= start && points.slice(boundary - size, boundary).join('') === separator) {
        return boundary;
      }
    }
  }
  return cutAt(points, start, end, minimum, level + 1);
}

function splitText(points: string[], range: Range, capacity: number, overlap: number): Range[] {
  if (range.end - range.start > capacity && overlap >= capacity) {
    throw new RangeError('OVERLAP_EXCEEDS_BODY_BUDGET: 标题和问题前缀后的正文预算必须大于 overlapChars');
  }
  const ranges: Range[] = [];
  let start = range.start;
  while (start < range.end) {
    const hardEnd = Math.min(start + capacity, range.end);
    const end = hardEnd === range.end ? hardEnd : cutAt(points, start, hardEnd, start + overlap + 1);
    ranges.push({ start, end });
    if (end === range.end) break;
    start = end - overlap;
  }
  return ranges;
}

// 表格以完整行装箱，既不切单元格，也不做字符 overlap。
function packRows(rows: Range[], capacity: number): Range[] {
  const ranges: Range[] = [];
  for (const row of rows) {
    const previous = ranges.at(-1);
    if (previous && row.end - previous.start <= capacity) previous.end = row.end;
    else ranges.push({ ...row });
  }
  return ranges;
}

/**
 * 纯函数：不调用 embedding、存储或发布；draft/withdrawn 也仅作为资料处理，不赋予可检索权限。
 * text 是用于 embedding 的完整字符串，标题、heading、问题或表头全部计入硬上限。
 * start/end 是块正文内的 code point 半开区间，不包含重复前缀，也不是 UTF-16 下标：
 * markdown/link 正文为原 text（link 仅标题/适用描述）；QA 为原 answer；table 为 rows.map(JSON.stringify + '\n').join('')。
 * 表格采用 JSON 行以无歧义保留空单元格、换行、引号和列关系；locator 原样回传，不解析页码或行号。
 */
export function chunkDocument(document: RagDocument, options?: RagChunkOptions): RagChunkResult {
  if (Buffer.byteLength(JSON.stringify(document),'utf8') > 2 * 1024 * 1024) throw new RangeError('DOCUMENT_SIZE_LIMIT');
  const normalized = ragDocumentSchema.parse(document);
  if (normalized.blocks.length > 1000) throw new RangeError('DOCUMENT_BLOCK_LIMIT');
  const config = optionsSchema.parse(options === undefined ? {} : options);
  const { blocks, ...metadata } = normalized;
  const scope = sha256(JSON.stringify({
    algorithm: 'rag-document.v1',
    ...metadata,
    config,
    bodySha256: sha256(JSON.stringify(blocks)),
  }));
  const parents: RagParentChunk[] = [];
  const children: RagChildChunk[] = [];
  let outputChars = 0;

  normalized.blocks.forEach((block, blockIndex) => {
    let prefix = [normalized.title, block.heading].filter(value => value.length > 0).join('\n') + '\n\n';
    let body: string;
    let rows: Range[] | undefined;
    if ('qa' in block) {
      prefix += `问题：${block.qa.question}\n答案：`;
      body = block.qa.answer;
    } else if ('table' in block) {
      prefix += `表头：${JSON.stringify(block.table.headers)}\n`;
      let offset = 0;
      rows = [];
      body = block.table.rows.map(row => {
        const line = JSON.stringify(row) + '\n';
        const start = offset;
        offset += length(line);
        rows!.push({ start, end: offset });
        return line;
      }).join('');
    } else {
      body = block.text;
    }
    const parentCapacity = config.parentChars - length(prefix);
    const childCapacity = config.childChars - length(prefix);
    if (childCapacity < 1) {
      throw new RangeError(`PREFIX_TOO_LARGE: 块 ${blockIndex} 的标题、问题或表头未留下正文预算`);
    }
    if (rows) {
      rows.forEach((row, rowIndex) => {
        if (row.end - row.start > childCapacity) {
          throw new RangeError(`TABLE_ROW_TOO_LARGE: 块 ${blockIndex} 行 ${rowIndex} 含超长单元格或整行超限，不能拆散行关系`);
        }
      });
    }
    const points = Array.from(body);
    const parentRanges = rows
      ? packRows(rows, parentCapacity)
      : splitText(points, { start: 0, end: points.length }, parentCapacity, 0);
    for (const parentRange of parentRanges) {
      const text = prefix + points.slice(parentRange.start, parentRange.end).join('');
      const parentId = 'parent_' + sha256(JSON.stringify([
        scope, blockIndex, parentRange.start, parentRange.end, sha256(text),
      ]));
      const parent: RagParentChunk = {
        parentId, blockIndex, text, ...parentRange, locator: block.locator, heading: block.heading,
      };
      outputChars += length(text);
      if (parents.length >= 5000 || outputChars > 4_000_000) throw new RangeError('CHUNK_OUTPUT_LIMIT');
      parents.push(parent);
      const childRanges = rows
        ? packRows(rows.filter(row => row.start >= parent.start && row.end <= parent.end), childCapacity)
        : splitText(points, parentRange, childCapacity, config.overlapChars);
      for (const childRange of childRanges) {
        const childText = prefix + points.slice(childRange.start, childRange.end).join('');
        outputChars += length(childText);
        if (children.length >= 10000 || outputChars > 4_000_000) throw new RangeError('CHUNK_OUTPUT_LIMIT');
        children.push({
          parentId,
          childId: 'child_' + sha256(JSON.stringify([
            scope, blockIndex, parentId, childRange.start, childRange.end, sha256(childText),
          ])),
          blockIndex,
          text: childText,
          ...childRange,
          locator: block.locator,
          heading: block.heading,
        });
      }
    }
  });
  return { document: normalized, options: config, parents, children };
}
