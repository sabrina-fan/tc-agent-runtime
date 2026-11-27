import { annotateTrace, traceAsync } from './trace.js';

export const historyAnswerRanking = Object.freeze({
  version: 'trial-answer-v1',
  candidateK: 32,
  rerankK: 48,
  model: 'qwen3.7-text-rerank',
  instruct:
    'Retrieve conversations where the teacher directly answers the learner question, including the exact object and requested detail. Prefer a concrete answer over matching words in the learner question alone.',
});

const accessQuery =
  /直播(?:间)?(?:的)?(?:入口|链\s*接)|(?:上课|听课|试听课|课程)(?:的)?(?:入口|链\s*接)|哪里(?:可以|去)?听课|从哪(?:儿|里)?进(?:直播|课堂)|(?:怎么|如何)(?:进|进入|找到)(?:直播|听课|上课|课堂)/u;
const deliveryTimeQuery = /什么时候|几点|多久|提前|哪天|何时|开课前|上课前|开播前/u;
const exactAccess = /(?:上课|听课|直播间|直播)(?:的)?(?:入口|链接)/u;
const delivery = /(?:发|发送|推送|私聊|推给|给你)[^。！？；]{0,24}(?:入口|链接)/u;
const time = /提前|开课前|上课前|直播前|开播前|晚[上间]|[一二三四五六七八九十\d]+点|(?:今|明)天|半小时/u;

export function historyLexicalQuery(question: string) {
  return accessQuery.test(question) ? question + ' 上课链接 听课链接 直播间链接' : question;
}

function dialogue(text: string) {
  return text.replace(/^会话 [^\n]*\n/u, '').replace(/^\d\d-\d\dT\d\d:\d\d /gmu, '');
}

export function courseAccessEvidence(question: string, text: string) {
  if (!accessQuery.test(question)) return 0;
  const lines = dialogue(text)
    .split('\n')
    .filter(line => line.startsWith('老师：'));
  const answers = lines.flatMap(line => line.split(/[。！？；!?;]/u)).map(line => line.replace(/\s+/gu, ''));
  if (!deliveryTimeQuery.test(question)) return answers.some(answer => exactAccess.test(answer)) ? 1 : 0;
  if (answers.some(answer => exactAccess.test(answer) && time.test(answer) && delivery.test(answer))) return 2;
  return answers.some(answer => exactAccess.test(answer)) ? 1 : 0;
}

type Candidate = { id: string; text: string };
type RankResult = { index: number; relevance_score: number };

export async function rankHistoryAnswers<T extends Candidate>(
  question: string,
  candidates: T[],
  topK: number,
  getApiKey: () => string,
  signal?: AbortSignal,
): Promise<T[]> {
  if (candidates.length < 2) return candidates.slice(0, topK);

  const answerEvidence = candidates.map(row => courseAccessEvidence(question, row.text));
  const direct = candidates.filter((_, i) => answerEvidence[i] === 2);
  if (direct.length) return direct.slice(0, topK);
  const orderByEvidence = (indices: number[]) =>
    indices
      .sort((a, b) => answerEvidence[b]! - answerEvidence[a]!)
      .slice(0, topK)
      .map(i => candidates[i]!);
  const request = {
    model: historyAnswerRanking.model,
    input: { query: historyLexicalQuery(question), documents: candidates.map(row => dialogue(row.text)) },
    parameters: { top_n: candidates.length, return_documents: false, instruct: historyAnswerRanking.instruct },
  };
  return traceAsync('rag.rerank', { model: request.model, candidateIds: candidates.map(c => c.id) }, async () => {
    try {
      const response = await fetch('https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + getApiKey(), 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.any([AbortSignal.timeout(2500), ...(signal ? [signal] : [])]),
      });
      if (!response.ok) throw new Error('HISTORY_RERANK_HTTP_' + response.status);
      const body = (await response.json()) as { output?: { results?: RankResult[] }; usage?: Record<string, number> };
      const results = body.output?.results;
      if (
        !Array.isArray(results) ||
        results.length !== candidates.length ||
        new Set(results.map(row => row.index)).size !== results.length ||
        results.some(
          row =>
            !Number.isInteger(row.index) ||
            row.index < 0 ||
            row.index >= candidates.length ||
            !Number.isFinite(row.relevance_score) ||
            row.relevance_score < 0 ||
            row.relevance_score > 1,
        )
      )
        throw new Error('HISTORY_RERANK_INVALID_RESPONSE');
      annotateTrace({ output: body.output, usage: body.usage });
      return orderByEvidence(results.map(row => row.index));
    } catch (error) {
      signal?.throwIfAborted();
      const code =
        error instanceof Error && /^HISTORY_RERANK_[A-Z0-9_]+$/u.test(error.message)
          ? error.message
          : 'HISTORY_RERANK_UNAVAILABLE';
      annotateTrace({ error: code, fallback: true });
      return orderByEvidence(candidates.map((_, i) => i));
    }
  });
}
