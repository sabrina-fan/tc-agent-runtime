import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { RagModels, RagModelError } from './rag-model.js';
import { RagStore, RagStoreError } from './rag-store.js';
import type { RagDocument } from './rag-document.js';
import { RagRetrieval } from './rag-retrieval.js';
import { createRagAssistantServer } from './rag-service.js';
import { RunRepository, RunFault } from './run-foundation.js';
import { once } from 'node:events';
import { runQa } from './qa.js';

// Explicit paid synthetic probe only, never runs during normal service startup/test.
async function main() {
  if (process.env.SCRM_RAG_ALLOW_PAID_PROBE !== '1' || !process.env.SCRM_RAG_DATABASE_URL) throw new Error('EXPLICIT_PROBE_OPT_IN_REQUIRED');
  const store = new RagStore(process.env.SCRM_RAG_DATABASE_URL); const api = new RagModels();
  const scope = { tenantId: 'probe-' + randomUUID(), courseId: 'synthetic-course', courseVersion: 'synthetic-v1', audience: 'teacher' as const };
  const docs: RagDocument[] = [
    { ...scope, sourceId:'account',version:'v1',title:'合成教学问答',kind:'qa',publication:'approved',blocks:[{heading:'账号起步',locator:'synthetic:qa:1',qa:{question:'新账号资料需要先准备哪些？',answer:'合成课程要求先准备昵称、个人简介、头像和主页背景，检查四者是否表达一致定位。'}}] },
    { ...scope, sourceId:'editing',version:'v1',title:'合成教学问答',kind:'qa',publication:'approved',blocks:[{heading:'视频剪辑',locator:'synthetic:qa:2',qa:{question:'视频节奏如何调整？',answer:'合成课程建议删去重复镜头，再检查字幕是否与语音对齐。'}}] },
  ];
  const published: RagDocument[] = [];
  try {
    await store.migrate();
    for (const doc of docs) {
      const record=await store.ingest(doc);
      const vectors=await api.embed(record.children.map(c=>c.text),'qwen3.7-text-embedding','document');
      await store.saveEmbeddings(record.documentKey,'qwen3.7-text-embedding',record.children.map((c,i)=>({childId:c.childId,vector:vectors.vectors[i]})));
      await store.publish(scope,doc.sourceId,doc.version,'qwen3.7-text-embedding',{actorId:'synthetic-probe-reviewer',confirmed:true});published.push(doc);
    }
    const question='主页的名字、头像这些要准备什么？';
    const q=await api.embed([question],'qwen3.7-text-embedding','query');
    const hits=await store.search(scope,'qwen3.7-text-embedding',q.vectors[0],10);
    const sorted=await api.rerank(question,hits.map(x=>x.text));
    const winner=hits[sorted.results[0].index];
    if(winner.sourceId!=='account')throw new Error('SYNTHETIC_RETRIEVAL_FAILED');
    const hidden=await store.search({...scope,tenantId:'other'},'qwen3.7-text-embedding',q.vectors[0]);
    if(hidden.length)throw new Error('ISOLATION_FAILED');
    console.log(JSON.stringify({scope:'synthetic-only',storedDocuments:docs.length,retrieved:hits.length,topSource:winner.sourceId,rerankModel:sorted.model,queryTokens:q.totalTokens,rerankTokens:sorted.totalTokens,isolation:'passed',parentContextRestored:Boolean(winner.parentText)}));
    if(process.env.SCRM_RAG_PROBE_ANSWER==='1') {
      const repo=new RunRepository(':memory:');
      const app=createRagAssistantServer({repository:repo,store,models:api,
        qa:async(raw,opts)=>{const r=await runQa(raw,opts);let parsed:unknown;try{parsed=JSON.parse(r.answer)}catch{};console.log(JSON.stringify({phase:'synthetic-output-shape',startsWithFence:r.answer.startsWith('```'),startsWithObject:r.answer.startsWith('{'),chars:r.answer.length,parsedKeys:parsed&&typeof parsed==='object'?Object.keys(parsed):null}));return r;},
        authenticate:async req=>{if(req.headers['x-synthetic-probe']!=='1')throw new RunFault('IDENTITY_REQUIRED',401);return {tenantId:scope.tenantId,actorId:'synthetic-teacher'}},
        resolveScope:async p=>{if(p.tenantId!==scope.tenantId)throw new RunFault('RAG_SCOPE_DENIED',403);return scope;}});
      app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
      try {
        const address=app.server.address();if(!address||typeof address==='string')throw new Error('PROBE_LISTEN');
        const url=`http://127.0.0.1:${address.port}`;const headers={'x-synthetic-probe':'1','Content-Type':'application/json','Idempotency-Key':'synthetic-probe-'+randomUUID()};
        const accepted=await fetch(url+'/api/ai/v1/agents/teacher-assistant/runs',{method:'POST',headers,body:JSON.stringify({input:{type:'message',parts:[{type:'text',text:question}]}})});
        if(accepted.status!==202)throw new Error('PROBE_CREATE_FAILED');
        const ack=await accepted.json() as {runId:string};await app.service.idle();
        const snapshot=await fetch(url+'/api/ai/v1/runs/'+ack.runId,{headers});const result=await snapshot.json() as any;
        if(result.status!=='succeeded'||!result.result?.sources?.length){console.log(JSON.stringify({phase:'v1-answer-failure',http:snapshot.status,status:result.status,code:result.error?.code??result.code??null}));throw new Error('PROBE_RAG_ANSWER_FAILED');}
        console.log(JSON.stringify({phase:'v1-answer',http:snapshot.status,status:result.status,outcome:result.result.outcome,summary:result.result.answer.summary,sources:result.result.sources.map((s:any)=>({sourceId:s.sourceId,title:s.title,version:s.version})),traceId:result.meta.traceId,usage:result.meta.usage}));
      } finally {app.server.closeAllConnections();await new Promise<void>(r=>app.server.close(()=>r()));await app.service.shutdown();await app.service.drain();repo.close();}
    }
  } finally {
    for(const doc of published)await store.withdraw(scope,doc.sourceId,doc.version,'synthetic-probe-reviewer');
    await store.close();
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)void main().catch(e=>{console.error(JSON.stringify({success:false,code:e instanceof RagModelError||e instanceof RagStoreError?e.code:'RAG_PROBE_FAILED'}));process.exitCode=1});
