import { Agent } from '@mastra/core/agent';
import type { Route } from './config.js';
import { createConfiguredRouteModel } from './agent-config.js';

// 「继续追问」推荐：回答生成完后，用一次不联网的快模型调用，
// 根据学员问题 + 助手最终回答生成最多 2 条、每条 ≤20 字的追问。
// 约束（对应 spec 的 suggestions 事件与 ADR 0001 的分工）：
// - 遵守宠物带货闸门：非宠物问题一律往宠物带货方向引导；
// - 任何失败（超时/异常/输出不可解析）都静默降级为空数组，前端不展示即可；
// - 本模块只做 Runtime 层，HTTP/SSE 契约由 BFF 负责。

const MAX_SUGGESTIONS = 2;
const MAX_SUGGESTION_LENGTH = 20;

const FOLLOWUP_SYSTEM_PROMPT = `你是宠物带货课程的选品教练助手。根据【学员问题】和【助手回答】，预测学员接下来最可能追问的问题。

要求：
- 最多 2 条，每条不超过 20 个字，口语化短句，以问号结尾。
- 学员会直接点击发送。用学员向教练提问的口吻，预测两个不同的下一步需求，不复述已答信息，不写教练的反问、邀约或建议。
- 只出宠物带货相关方向（选品、素材、发布、数据、售后）。学员问的是别的类目时，追问要引导回宠物带货。
- 只输出一个 JSON 数组，如 ["追问1","追问2"]，不要输出任何其他文字。`;

export type FollowupGenerator = (question: string, answer: string) => Promise<string[]>;

function parseSuggestions(raw: string): string[] {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || text.length > MAX_SUGGESTION_LENGTH) continue;
    seen.add(text);
    if (seen.size >= MAX_SUGGESTIONS) break;
  }
  return [...seen];
}

export function createFollowupGenerator(config: {
  route: Route;
  apiKey: string;
}): FollowupGenerator {
  const agent = new Agent({
    id: 'commerce-followup',
    name: '带货追问推荐',
    instructions: FOLLOWUP_SYSTEM_PROMPT,
    model: createConfiguredRouteModel(config.route, config.apiKey),
    maxRetries: 0,
    defaultOptions: {
      maxSteps: 1,
      modelSettings: Object.assign(
        { temperature: 0.4, maxRetries: 0 },
        { forceGenerate: true, chatWithGenerate: true, chatWithNetwork: false, chatWithLegacyStream: false },
      ),
    },
  });
  return async function generate(question, answer) {
    try {
      const result = await agent.generate(
        `【学员问题】${question}\n【助手回答】${answer}`,
      );
      return parseSuggestions(result.text);
    } catch {
      return [];
    }
  };
}
