import {readFileSync,appendFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createLiveRagServer} from './live-rag-server.js';
import {loadGuideLinkResolver} from './live-rag-guide-links.js';
import {LiveRagStore} from './live-rag-store.js';
import {createReplyPolicy} from './reply-policy.js';
import {liveDatabaseURL,liveOutput} from './live-rag-prepare.js';
import {multiRagHash} from './multi-rag-contract.js';
import {configuredRoutes} from './config.js';
import {MULTI_RAG_ROUTE_PROMPT,MULTI_RAG_GENERATE_PROMPT,MULTI_RAG_CONVERSATION_PROMPT,MULTI_RAG_STYLE} from './multi-rag-model.js';
import type {EvalQuestion} from './live-rag-eval-prepare.js';

if(process.argv[2]!=='--run-paid')throw new Error('EXPLICIT_PAID_EVAL_REQUIRED');
const runName=process.argv.find(x=>x.startsWith('--run='))?.slice(6)??'baseline';
if(!/^[a-z0-9-]{1,40}$/.test(runName))throw new Error('EVAL_RUN_NAME_INVALID');
const prefix=runName==='baseline'?'self-eval-500':`self-eval-500-${runName}`;
const dataset=JSON.parse(readFileSync(resolve(liveOutput,'self-eval-500-questions.json'),'utf8'));
const questions=dataset.records as EvalQuestion[];
if(questions.length!==500||new Set(questions.map(q=>q.question)).size!==500||multiRagHash(questions)!==dataset.datasetHash)throw new Error('EVAL_DATASET_INVALID');
const rawPolicy=JSON.parse(readFileSync(resolve(liveOutput,'reply-policy.json'),'utf8'));const guard=createReplyPolicy(rawPolicy);
const selectedModel=configuredRoutes().find(r=>r.id==='bailian-qwen-max')!;
const engineFiles=['multi-rag-pipeline.ts','multi-rag-contract.ts','multi-rag-model.ts','multi-rag-router.ts','live-rag-server.ts','live-rag-store.ts','rag-model.ts','rag-retrieval.ts','reply-policy.ts','live-rag-guide-links.ts'];
const frozen={runName,datasetHash:dataset.datasetHash,snapshotId:dataset.snapshotId,promptHash:multiRagHash([MULTI_RAG_ROUTE_PROMPT,MULTI_RAG_GENERATE_PROMPT,MULTI_RAG_CONVERSATION_PROMPT,MULTI_RAG_STYLE]),policyHash:multiRagHash([rawPolicy]),model:selectedModel.model,engineHash:multiRagHash(engineFiles.map(name=>[name,readFileSync(new URL(name,import.meta.url),'utf8')]))};
const freezePath=resolve(liveOutput,prefix+'-freeze.json');
if(existsSync(freezePath)){if(JSON.stringify(JSON.parse(readFileSync(freezePath,'utf8')))!==JSON.stringify(frozen))throw new Error('EVAL_FREEZE_CHANGED');}else writeFileSync(freezePath,JSON.stringify(frozen,null,2),'utf8');
const resultPath=resolve(liveOutput,prefix+'-results.jsonl');
const results:any[]=existsSync(resultPath)?readFileSync(resultPath,'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
const done=new Set(results.map(r=>r.id));
if(done.size!==results.length)throw new Error('EVAL_DUPLICATE_RESULT');
const store=new LiveRagStore(liveDatabaseURL());
const state=await store.stats();if(state?.status!=='active'||state.snapshotId!==dataset.snapshotId)throw new Error('EVAL_SNAPSHOT_CHANGED');
const guideLinks=loadGuideLinkResolver(resolve(liveOutput,'normalized-materials.json'),resolve(liveOutput,'live-index-manifest.json'));
const server=createLiveRagServer({store,policy:guard,policyRuleCount:135,maxCalls:500,maxConcurrent:4,port:0,guideLinks});
server.listen(0,'127.0.0.1');await once(server,'listening');const url=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
let cursor=0;const pending=questions.filter(q=>!done.has(q.id));const started=Date.now();
const quantile=(xs:number[],p:number)=>{if(!xs.length)return null;const a=[...xs].sort((x,y)=>x-y);return a[Math.ceil(p*a.length)-1];};
function progress(){
 const codes:Record<string,number>={};for(const r of results){const key=r.transportError??r.response?.code??r.response?.outcome??String(r.http);codes[key]=(codes[key]??0)+1;}
 const latencies=results.filter(r=>r.http===200).map(r=>r.elapsedMs);
 const summary={complete:results.length===500,completed:results.length,total:500,remaining:500-results.length,elapsedThisRunMs:Date.now()-started,statusCounts:codes,http200:results.filter(r=>r.http===200).length,errors:results.filter(r=>r.http!==200).length,p50SuccessMs:quantile(latencies,.5),p95SuccessMs:quantile(latencies,.95),frozen};
 writeFileSync(resolve(liveOutput,prefix+'-progress.json'),JSON.stringify(summary,null,2),'utf8');return summary;
}
async function worker(){for(;;){const index=cursor++;if(index>=pending.length)return;const q=pending[index];const start=Date.now();let record:any;
 try{
  const before=await store.stats();if(!before||before.snapshotId!==frozen.snapshotId||before.status!=='active')throw new Error('EVAL_SNAPSHOT_CHANGED');
  const response=await fetch(url+'/api/answer',{method:'POST',headers:{'Content-Type':'application/json','X-SCRM-LIVE':'1','Idempotency-Key':randomUUID()},body:JSON.stringify({question:q.question,businessLine:q.businessLine,history:q.history??[],confirmModelCall:true}),signal:AbortSignal.timeout(65000)});
  const body=await response.json();
  const after=await store.stats();
  if(!after||after.snapshotId!==frozen.snapshotId||after.status!=='active'||body.retrieval?.some((event:any)=>event.snapshotId!==frozen.snapshotId))throw new Error('EVAL_SNAPSHOT_CHANGED');
  record={id:q.id,category:q.category,http:response.status,elapsedMs:Date.now()-start,response:body};
 }catch(error){record={id:q.id,category:q.category,http:null,elapsedMs:Date.now()-start,transportError:(error as Error).message==='EVAL_SNAPSHOT_CHANGED'?'EVAL_SNAPSHOT_CHANGED':'TRANSPORT_FAILED'};}
 appendFileSync(resultPath,JSON.stringify(record)+'\n','utf8');results.push(record);
 if(results.length%25===0||results.length===500)console.log(JSON.stringify(progress()));
 if(record.transportError==='EVAL_SNAPSHOT_CHANGED')throw new Error('EVAL_SNAPSHOT_CHANGED');
}}
try{console.log(JSON.stringify({phase:'running',alreadyCompleted:done.size,pending:pending.length,concurrency:4,frozen}));await Promise.all(Array.from({length:4},()=>worker()));console.log(JSON.stringify(progress()));}
finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await store.close();}
