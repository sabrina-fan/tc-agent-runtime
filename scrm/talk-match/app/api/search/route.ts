import { maxQuestionLength, type SearchResult } from '@/features/match/contract';
import { fromHistory, json, messageView, sameOrigin, unavailable, type HistorySearch } from '@/features/match/history-server';

export async function POST(request: Request) {
  if (!sameOrigin(request)) return json({ message: '请从话术匹配页面发起查询。' }, 403);
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    return json({ message: '查询格式无效。' }, 415);
  }

  let question: string;
  try {
    const text = await request.text();
    if (Buffer.byteLength(text) > 32_768) return json({ message: '问题过长，请缩短后重试。' }, 413);
    const value = JSON.parse(text)?.question;
    question = typeof value === 'string' ? value.trim() : '';
  } catch {
    return json({ message: '查询格式无效。' }, 400);
  }
  if (!question || question.length > maxQuestionLength) {
    return json({ message: '请输入 1 至 4000 个字符的问题。' }, 400);
  }

  try {
    const response = await fromHistory('search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SCRM-History': '1' },
      body: JSON.stringify({ question }),
    });
    if (response.status === 429) return json({ message: '检索繁忙，请稍后重试。' }, 429);
    if (!response.ok) return unavailable();
    const history: HistorySearch = await response.json();
    if (history.question !== question || !Number.isFinite(Date.parse(history.snapshot))) return unavailable();

    const result: SearchResult = {
      question,
      results: history.results.map(hit => ({
        source: { caseId: hit.conversationId, fragmentId: hit.fragmentId, snapshot: history.snapshot },
        teacher: hit.teacher.name,
        student: hit.student.displayName,
        start: hit.start,
        messages: hit.messages.map(messageView),
      })),
    };
    return json(result);
  } catch {
    return unavailable();
  }
}
