import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// 仅离线读取已落盘结果；不加载运行服务、数据库或凭据。
const runName=process.argv.find(x=>x.startsWith('--run='))?.slice(6)??'baseline';
if(!/^[a-z0-9-]{1,40}$/.test(runName))throw new Error('EVAL_RUN_NAME_INVALID');
const output=resolve(process.argv.find(x=>x.startsWith('--output='))?.slice(9)??fileURLToPath(new URL('../../../.workbuddy/output/material-review-20261111',import.meta.url)));
const prefix=runName==='baseline'?'self-eval-500':`self-eval-500-${runName}`;
const d=JSON.parse(readFileSync(resolve(output,'self-eval-500-questions.json'),'utf8'));
const f=JSON.parse(readFileSync(resolve(output,prefix+'-freeze.json'),'utf8'));
const results=readFileSync(resolve(output,prefix+'-results.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));
const ids=new Set(d.records.map((x:{id:string})=>x.id));
const resultIds=new Set(results.map(r=>r.id));
const duplicateIds=results.length-resultIds.size;
const duplicateQuestionIds=d.records.length-ids.size;
const unknownIds=results.filter(r=>!ids.has(r.id)).map(r=>r.id);
const mismatchedSnapshots=results.filter(r=>r.response?.retrieval?.some((event:{snapshotId:string})=>event.snapshotId!==f.snapshotId)).map(r=>r.id);
const excessiveStages=results.filter(r=>{const c=r.response?.observed;return c&&(c.routeCalls>2||c.rerankCalls>1||c.generateCalls>1||c.embeddingCalls>4);}).map(r=>r.id);
const missingIds=d.records.filter((q:{id:string})=>!resultIds.has(q.id)).map((q:{id:string})=>q.id);
const datasetHash=createHash('sha256').update(JSON.stringify(d.records)).digest('hex');
const check={runName,questions:d.records.length,completed:results.length,uniqueQuestions:new Set(d.records.map((r:{question:string})=>r.question)).size,datasetHashMatches:datasetHash===d.datasetHash&&d.datasetHash===f.datasetHash,snapshotMatches:d.snapshotId===f.snapshotId,duplicateQuestionIds,duplicateIds,unknownIds,mismatchedSnapshots,excessiveStages,missingIds,knownLimits:['进程内幂等不能避免供应商完成后、结果落盘前崩溃造成的重复费用。','提示词冻结不能冻结供应商模型内部版本。','部分请求在检索完成前终止，没有检索事件不代表已验证快照。','离线完整性通过不代表业务答复正确，也不能复原未提供的200题批测执行器。']};
console.log(JSON.stringify(check));
if(!check.questions||!check.datasetHashMatches||!check.snapshotMatches||duplicateQuestionIds||duplicateIds||unknownIds.length||mismatchedSnapshots.length||excessiveStages.length||missingIds.length)process.exitCode=1;
