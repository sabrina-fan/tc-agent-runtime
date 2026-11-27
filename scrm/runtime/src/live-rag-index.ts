import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {LiveRagStore} from './live-rag-store.js';
import {liveRagChunkSchema,LIVE_RAG_EMBEDDING_MODEL} from './live-rag-contract.js';
import {RagModels} from './rag-model.js';
import {liveOutput,liveDatabaseURL} from './live-rag-prepare.js';

export async function indexLiveCorpus(maxBatches=Infinity){
 const manifest=JSON.parse(readFileSync(resolve(liveOutput,'live-index-manifest.json'),'utf8'));
 const chunks=liveRagChunkSchema.array().parse(manifest.chunks);
 const store=new LiveRagStore(liveDatabaseURL());const models=new RagModels();
 const reportPath=resolve(liveOutput,'live-index-progress.json');
 let calls=0,knownTokens=0;const started=Date.now();
 try{
  await store.migrate();const staged=await store.stage(manifest.snapshotId,chunks);
  console.log(JSON.stringify({phase:'staged',...staged}));
  if(staged.status==='active')return staged;
  for(let batch=0;batch<maxBatches;batch++){
   const pending=await store.pending(manifest.snapshotId,20);if(!pending.length)break;
   // One call per batch, no hidden retries. Successfully saved vectors are skipped on resume.
   const response=await models.embed(pending.map(c=>c.text),LIVE_RAG_EMBEDDING_MODEL,'document');calls++;
   await store.saveVectors(manifest.snapshotId,pending.map((c,index)=>({id:c.id,vector:response.vectors[index]})));
   knownTokens+=response.totalTokens??0;
   if(batch===0||(batch+1)%25===0){
    const stats=await store.stats(manifest.snapshotId);const report={phase:'embedding',callsThisRun:calls,knownTokensThisRun:knownTokens,elapsedMs:Date.now()-started,stats};
    writeFileSync(reportPath,JSON.stringify(report,null,2),'utf8');console.log(JSON.stringify(report));
   }
  }
  const stats=await store.stats(manifest.snapshotId);
  const final=stats&&stats.chunks===stats.vectors?await store.activate(manifest.snapshotId):stats;
  const report={phase:final?.status==='active'?'active':'paused',callsThisRun:calls,knownTokensThisRun:knownTokens,elapsedMs:Date.now()-started,stats:final};
  writeFileSync(reportPath,JSON.stringify(report,null,2),'utf8');console.log(JSON.stringify(report));return final;
 }finally{await store.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const batches=process.argv.includes('--probe')?1:Infinity;
 indexLiveCorpus(batches).catch(error=>{console.error(JSON.stringify({phase:'failed',code:typeof error?.code==='string'?error.code:'LIVE_INDEX_FAILED',httpStatus:error?.httpStatus??null,costWarning:'Earlier completed provider calls may have been charged. Saved vectors are reused; failed batch is not retried automatically.'}));process.exitCode=1;});
}
