import type { Conversation } from '@/features/match/contract';
import { fromHistory, json, messageView, sameOrigin, unavailable, type HistoryConversation } from '@/features/match/history-server';

export async function GET(request: Request) {
  if (!sameOrigin(request)) return json({ message: '请从话术匹配页面查看原会话。' }, 403);
  const query = new URL(request.url).searchParams;
  const caseId = query.get('caseId') ?? '';
  const fragmentId = query.get('fragmentId') ?? '';
  const snapshot = query.get('snapshot') ?? '';
  const cursor = query.get('cursor');
  if (!/^[FZ]\d{2,3}$/u.test(caseId) || !/^\d{3}$/u.test(fragmentId.slice(caseId.length + 1)) ||
      !fragmentId.startsWith(`${caseId}-`) || !Number.isFinite(Date.parse(snapshot)) ||
      (cursor !== null && !/^\d{1,8}$/u.test(cursor))) {
    return json({ message: '原会话定位信息无效，请重新检索。' }, 400);
  }

  try {
    const params = new URLSearchParams({ fragmentId });
    if (cursor !== null) params.set('cursor', cursor);
    const response = await fromHistory(`conversations/${caseId}?${params}`);
    if (response.status === 404) return json({ message: '找不到这条原会话，请重新检索。' }, 404);
    if (response.status === 422) return json({ message: '这页消息已不可用，请重新定位命中。' }, 422);
    if (!response.ok) return unavailable();
    const history: HistoryConversation = await response.json();
    if (history.snapshot !== snapshot) {
      return json({ message: '历史资料已更新，请重新检索后查看原会话。' }, 409);
    }

    const result: Conversation = {
      teacher: history.teacher.name,
      student: history.student.displayName,
      snapshot: history.snapshot,
      pagination: history.pagination,
      messages: history.messages.map(message => ({ ...messageView(message), matched: message.matched })),
    };
    return json(result);
  } catch {
    return unavailable();
  }
}
