import {createTool} from '@mastra/core/tools';
import {planLookupSchema,planToolDescription,readPlanTerms} from './reply-lookup-tools.js';
import {z} from 'zod';
import {courseTimePolicy,courseTimePolicyDigest} from './course-time.js';
import type {MultiRagTrustedFacts} from './multi-rag-contract.js';

type BusinessLine='2-1'|'3-1'|'4-1';
type ToolObservation={key:'getCourseTimePolicy'|'searchLearnerMemory';status:'ready'|'not_connected'|'not_applicable';version?:string};
// Direct reuse of the versioned read-only policy; no HTTP server, external call or write.
function timeResult(businessLine:BusinessLine){
 return businessLine==='3-1'
  ?{status:'ready' as const,...courseTimePolicy,policySha256:courseTimePolicyDigest}
  :{status:'not_applicable' as const,reason:'NO_CONFIRMED_TIME_POLICY_FOR_BUSINESS_LINE'};
}
const memoryResult=()=>({status:'not_connected' as const,memories:[] as [],memoryPersistence:'disabled' as const});
export function createUnifiedAuxiliaryTools(businessLine:BusinessLine){
 return {
  ...(businessLine==='3-1'?{getPlanEntitlements:createTool({id:'getPlanEntitlements',description:planToolDescription,
    inputSchema:planLookupSchema,execute:async input=>readPlanTerms(input)})}:{}),
  getCourseTimePolicy:createTool({id:'getCourseTimePolicy',description:'只读查询当前授权业务线的通用直播时段；不代表某日期开课、回放或调课已完成。业务线由宿主绑定。',inputSchema:z.object({}).strict(),execute:async()=>timeResult(businessLine)}),
  searchLearnerMemory:createTool({id:'searchLearnerMemory',description:'查询当前学员记忆的能力入口；当前尚未连接，只返回not_connected和空结果，不保存候选。',inputSchema:z.object({query:z.string().trim().min(1).max(300)}).strict(),execute:async()=>memoryResult()}),
 };
}
/** Fixed host facts only. No user-controlled text is inserted as policy or memory data. */
export function collectUnifiedReplyToolFacts(question:string,businessLine:BusinessLine):{facts:MultiRagTrustedFacts;tools:ToolObservation[]}{
 const facts:{kind:'time'|'memory';text:string}[]=[];
 const tools:ToolObservation[]=[];
 const timeQuestion=/(?:直播|上课|开课|课程|正式课)/u.test(question)
  &&/(?:几点|时间|时段|上午|早上|晚上|下午|哪天|什么时候|改到|调整|回放|更新)/u.test(question);
 if(timeQuestion){
  const result=timeResult(businessLine);
  facts.push({kind:'time',text:JSON.stringify(result)});
  tools.push({key:'getCourseTimePolicy',status:result.status,...(result.status==='ready'?{version:courseTimePolicy.version}:{})});
 }
 // Always declare absence of persistent memory, so candidates cannot be mistaken for saved state.
 facts.push({kind:'memory',text:JSON.stringify(memoryResult())});
 tools.push({key:'searchLearnerMemory',status:'not_connected'});
 return {facts,tools};
}
