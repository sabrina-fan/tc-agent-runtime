import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {configuredRoutes,credentialFor} from './config.js';
import {MULTI_RAG_GENERATE_BASE_PROMPT,MULTI_RAG_GENERATE_PROMPT,MULTI_RAG_ROUTE_BASE_PROMPT,MULTI_RAG_ROUTE_PROMPT,MULTI_RAG_STYLE} from './multi-rag-model.js';
import {multiRagGenerationSchema,multiRagRouteOutputSchema} from './multi-rag-contract.js';

// Explicit opt-in only; synthetic facts are never added to a knowledge index.
if(process.argv[2]!=='--run-paid')throw new Error('EXPLICIT_PAID_BENCHMARK_REQUIRED');
const route=configuredRoutes().find(r=>r.id==='bailian-qwen-max')!;
const examples=[
 {name:'conditional',question:'老师，合成甲课程的回放能看多久？',sources:[
  {sourceId:'s1',sourceKey:'business-qa',content:'合成甲课程仅用于测试：A1：基础班回放有效7天。A2：进阶班回放有效30天。两者适用于不同班型。当前学员班型未知。'}]},
 {name:'conflict',question:'老师，合成乙课程配套测试材料的费用是多少？',sources:[
  {sourceId:'s1',sourceKey:'business-qa',content:'合成乙课程测试材料费80元，适用同一班型和同一时期；此条未确认生效。'},
  {sourceId:'s2',sourceKey:'business-docs',content:'合成乙课程测试材料费120元，适用同一班型和同一时期；此条未确认生效。无规则判定哪个版本正确。'}]},
 {name:'multi-request',question:'老师，合成丙课程几点开始？有没有回放？能不能保证我学完有收入？',sources:[
  {sourceId:'s1',sourceKey:'business-qa',content:'合成丙课程仅用于测试，每周三19:30开始，提供回放。'},
  {sourceId:'s2',sourceKey:'business-docs',content:'合成丙课程不承诺收入，学习效果受实践和个人情况影响。'}]},
];
const reports:Record<string,unknown>[]=[];
async function call(phase:string,name:string,variant:'before'|'after',system:string,input:unknown,repeat:number){
 const started=performance.now();
 try{
  const response=await fetch(route.baseURL.replace(/\/$/,'')+'/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${credentialFor(route)}`,'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(30000),body:JSON.stringify({model:route.model,temperature:0,stream:false,enable_thinking:false,response_format:{type:'json_object'},max_tokens:phase==='route'?700:1800,messages:[{role:'system',content:system},{role:'user',content:JSON.stringify({kind:'untrusted_input_data',input})}]})});
  if(!response.ok)throw new Error('MODEL_REQUEST_FAILED');
  const envelope=await response.json();const output=JSON.parse(envelope.choices[0].message.content);
  if(phase==='route')multiRagRouteOutputSchema.parse(output);else multiRagGenerationSchema.parse(output);
  const report={phase,name,variant,repeat,elapsedMs:Math.round(performance.now()-started),output,usage:envelope.usage};
  reports.push(report);console.log(JSON.stringify(report));
 }catch{const report={phase,name,variant,repeat,elapsedMs:Math.round(performance.now()-started),error:'BENCHMARK_CALL_FAILED'};reports.push(report);console.log(JSON.stringify(report));}
}
for(let repeat=0;repeat<2;repeat++)for(const example of examples){
 for(const variant of repeat%2===0?['before','after'] as const:['after','before'] as const){
  await call('generate',example.name,variant,[variant==='before'?MULTI_RAG_GENERATE_BASE_PROMPT:MULTI_RAG_GENERATE_PROMPT,MULTI_RAG_STYLE].join('\n'),{question:example.question,evidence:{kind:'untrusted_evidence_data',sources:example.sources}},repeat+1);
 }
}
for(let repeat=0;repeat<2;repeat++)for(const variant of repeat%2===0?['before','after'] as const:['after','before'] as const){
 await call('route','multi-route',variant,variant==='before'?MULTI_RAG_ROUTE_BASE_PROMPT:MULTI_RAG_ROUTE_PROMPT,{question:'老师，我不会做文字卡片视频，跟不上课有点灰心，还想知道这节课作业要求是什么。'},repeat+1);
}
const median=(xs:number[])=>{const s=[...xs].sort((a,b)=>a-b);return s.length%2?s[(s.length-1)/2]:(s[s.length/2-1]+s[s.length/2])/2;};
const summary=Object.fromEntries(['generate','route'].map(phase=>[phase,Object.fromEntries(['before','after'].map(variant=>{const rows=reports.filter(r=>r.phase===phase&&r.variant===variant&&!r.error);return [variant,{successfulCalls:rows.length,medianMs:median(rows.map(r=>r.elapsedMs as number)),meanMs:Math.round(rows.reduce((s,r)=>s+(r.elapsedMs as number),0)/rows.length)}];}))]));
writeFileSync(resolve(import.meta.dirname,'../../../.workbuddy/output/material-review-20261111/multi-answer-latency-benchmark.json'),JSON.stringify({model:route.model,syntheticOnly:true,pairedOrder:'AB then BA',limitations:['Small sample; no p95 or population latency claim.','Fixed evidence, not a retrieval-recall evaluation.','No judge model; output quality requires inspection.','Does not resolve missing evidence, stale knowledge or missing metadata.'],summary,reports},null,2),'utf8');
console.log(JSON.stringify({summary}));
