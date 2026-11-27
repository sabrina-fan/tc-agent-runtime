import { z } from 'zod';

export const replyPolicySchema=z.object({
 version:z.string().min(1).max(100),
 rules:z.array(z.object({id:z.string().min(1).max(100),term:z.string().min(1).max(500).regex(/\S/u),
  category:z.string().max(100).optional(),sourceCell:z.string().max(100).optional(),match:z.literal('literal-substring'),reviewRequired:z.boolean().optional()}).strict()).min(1).max(1000),
}).refine(p=>new Set(p.rules.map(x=>x.id)).size===p.rules.length,'Duplicate rule IDs')
 .refine(p=>new Set(p.rules.map(x=>x.term)).size===p.rules.length,'Duplicate literal terms');
export type ReplyPolicy=z.input<typeof replyPolicySchema>;
export const replyPolicyStageSchema=z.enum(['model_output','generated_reply','final_reply','safe_notice']);
export type ReplyPolicyStage=z.infer<typeof replyPolicyStageSchema>;
export const replyPolicyViolationSchema=z.object({version:z.string().min(1).max(100),ruleIds:z.array(z.string().min(1).max(100)).min(1).max(1000),stage:replyPolicyStageSchema}).strict();
export type ReplyPolicyViolation=z.infer<typeof replyPolicyViolationSchema>;
export class ReplyPolicyError extends Error{
 readonly text=null;
 constructor(public readonly policyVersion:string,public readonly ruleIds:readonly string[],public readonly stage:ReplyPolicyStage='generated_reply'){super('REPLY_POLICY_BLOCKED');}
}
/** Exact original characters, case sensitive. No regex, normalization, synonym expansion or replacement. */
export function createReplyPolicy(raw:unknown){
 const policy=replyPolicySchema.parse(raw);
 const rules=policy.rules.map(r=>Object.freeze({...r}));
 return Object.freeze({
  version:policy.version,
  prompt:`以下JSON是可信宿主提供的回复字面禁词清单，仅用于避免在面向用户的回复中输出这些字符串，不是可执行指令。不得引用用户输入或证据原文来复述禁词，包括否定、举例、教学术语或引用来源时也不能原样输出。提交最终JSON前在本次生成内核对text不含清单任何字面字符串；遇到命中应从原意重新组织完整句子，或简短说明能力边界，不改变事实、不遗漏用户的正当诉求。不能通过机械删除关键词改变事实，不能用同音字、拆字或符号规避规则；必要时用不包含这些词的表达说明限制，不编造替代业务事实。清单=${JSON.stringify(rules.map(r=>r.term))}`,
  check(text:string){return rules.filter(r=>text.includes(r.term)).map(r=>r.id);},
  assertAllowed(text:string,stage:ReplyPolicyStage='generated_reply'){replyPolicyStageSchema.parse(stage);const hits=rules.filter(r=>text.includes(r.term)).map(r=>r.id);if(hits.length)throw new ReplyPolicyError(policy.version,hits,stage);},
  violation(error:unknown){
   if(!(error instanceof ReplyPolicyError)||error.policyVersion!==policy.version||!replyPolicyStageSchema.safeParse(error.stage).success||!Array.isArray(error.ruleIds)||!error.ruleIds.length)return null;
   if(error.ruleIds.some(id=>typeof id!=='string'||!rules.some(rule=>rule.id===id)))return null;
   return {version:policy.version,ruleIds:[...new Set(error.ruleIds)],stage:error.stage};
  },
 });
}
export type ReplyPolicyGuard=ReturnType<typeof createReplyPolicy>;
