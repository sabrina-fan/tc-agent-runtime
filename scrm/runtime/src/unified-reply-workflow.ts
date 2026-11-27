import {z} from 'zod';
import {createStep,createWorkflow} from '@mastra/core/workflows';
import {getLocalUnifiedReplyService,unifiedReplyInputSchema,unifiedReplyFieldsSchema} from './unified-reply.js';
import type {UnifiedReplyService} from './unified-reply.js';
import {safeUnifiedReplyError} from './unified-reply-model.js';
import {multiRagSourceKeySchema,reviewDispositionSchema,renderCoachReviewText} from './multi-rag-contract.js';
import {guideUrlSchema} from './live-rag-guide-links.js';

export const unifiedReplyWorkflowInput=unifiedReplyInputSchema.extend({confirmModelCall:z.literal(true)}).strict();
export const unifiedReplyWorkflowOutput=unifiedReplyFieldsSchema.extend({
 text:z.string().min(1),traceId:z.string().uuid(),
 reviewDisposition:reviewDispositionSchema.optional(),candidateText:z.string().optional(),automaticSendAllowed:z.literal(false).optional(),
 outcome:z.enum(['answered','partial','no_evidence','conversational']),
 sources:z.array(z.object({sourceId:z.string(),evidenceId:z.string(),sourceKey:multiRagSourceKeySchema,title:z.string(),version:z.string()}).strict()).max(4),
 answerLinks:z.array(z.object({title:z.string(),url:guideUrlSchema,evidenceId:z.string()}).strict()).max(40),
 warnings:z.array(z.string()).max(24),
}).strict();
/** Local read-only workflow wrapper. All answer generation remains inside the shared core. */
export function createUnifiedReplyWorkflow(options:{execute?:UnifiedReplyService;deliveryMode?:'coach_review'|'strict'}={}){
 const validate=createStep({id:'validate-reply-request',description:'校验角色、问题、近期对话及本次收费调用确认；不授予资料权限',inputSchema:unifiedReplyWorkflowInput,outputSchema:unifiedReplyWorkflowInput,
  retries:0,
  execute:async({inputData})=>unifiedReplyWorkflowInput.parse(inputData),
 });
 const reply=createStep({id:'execute-unified-reply',description:'调用与双Agent及12089相同的统一核心：AI自主选择四源工具、仅召回选中来源、统一重排、生成、禁词和指南原链接',inputSchema:unifiedReplyWorkflowInput,outputSchema:unifiedReplyWorkflowOutput,
  retries:0,
  execute:async({inputData,abortSignal})=>{
   abortSignal.throwIfAborted();
   const {confirmModelCall:_confirmed,...request}=unifiedReplyWorkflowInput.parse(inputData);
   try{
    const service=options.execute??await getLocalUnifiedReplyService();
    const result=await service(request,{tenantId:'local-development',actorId:'local-workflow',deliveryMode:options.deliveryMode==='strict'?undefined:'coach_review',signal:abortSignal});
    abortSignal.throwIfAborted();
    if(result.status!==200)throw safeUnifiedReplyError(result.body.code);
    if(result.recheck&&!await result.recheck())throw safeUnifiedReplyError('INDEX_NOT_READY');
    abortSignal.throwIfAborted();
    const parsedReview=reviewDispositionSchema.optional().safeParse(result.body.reviewDisposition);
    if(!parsedReview.success)throw safeUnifiedReplyError();
    const review=options.deliveryMode!=='strict'?parsedReview.data:undefined;
    if(!review&&result.body.replyOutcome==='human_required')throw safeUnifiedReplyError('HUMAN_REVIEW_REQUIRED');
    const fields=unifiedReplyFieldsSchema.parse(result.body);
    if(typeof result.body.text!=='string'||!result.body.text.trim()||fields.replyMessages?.length===0||review?.candidateAvailable===false)throw safeUnifiedReplyError();
    if(fields.replyMessages&&fields.replyMessages.join('\n\n')!==result.body.text)throw safeUnifiedReplyError();
    const text=review?renderCoachReviewText(result.body.text as string,review):result.body.text;
    return unifiedReplyWorkflowOutput.parse({...fields,text,traceId:result.body.traceId,outcome:result.body.outcome,sources:result.body.sources,answerLinks:result.body.answerLinks,warnings:result.body.warnings,
     ...(review?{reviewDisposition:review,automaticSendAllowed:false,candidateText:review.candidateAvailable?result.body.text:'',replyMessages:[text]}:{})});
   }catch(error){throw safeUnifiedReplyError(abortSignal.aborted?'REQUEST_ABORTED':error instanceof Error?error.message:undefined);}
  },
 });
 const output=createStep({id:'return-verified-reply',description:'原样输出已检查答复与公开引用，不再次调用模型；失败不会自动重试',inputSchema:unifiedReplyWorkflowOutput,outputSchema:unifiedReplyWorkflowOutput,
  retries:0,
  execute:async({inputData})=>unifiedReplyWorkflowOutput.parse(inputData),
 });
 return createWorkflow({id:'unified-four-source-reply',description:'双角色统一四源回复；与Studio对话和12089共用核心。查看不收费；运行需confirmModelCall=true。仅本地，角色不授予额外权限。',inputSchema:unifiedReplyWorkflowInput,outputSchema:unifiedReplyWorkflowOutput})
  .then(validate).then(reply).then(output).commit();
}
export const unifiedReplyWorkflow=createUnifiedReplyWorkflow();
