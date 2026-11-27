import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {test} from 'node:test';

const exec=promisify(execFile);
const script=resolve(import.meta.dirname,'live-rag-eval-integrity.ts');

test('离线 CLI 不把中断、重复、未知题号或冻结漂移当作完整回归通过',async t=>{
 const root=await mkdtemp(resolve(tmpdir(),'scrm-eval-integrity-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const records=[{id:'synthetic-1',question:'合成问题一'},{id:'synthetic-2',question:'合成问题二'}];
 const datasetHash=createHash('sha256').update(JSON.stringify(records)).digest('hex');
 const dataset={records,datasetHash,snapshotId:'synthetic-snapshot'};
 const freeze={datasetHash,snapshotId:dataset.snapshotId};
 const rows=records.map(q=>({id:q.id,http:200,response:{outcome:'answered',retrieval:[{snapshotId:dataset.snapshotId}],observed:{routeCalls:1,rerankCalls:1,generateCalls:1,embeddingCalls:1}}}));
 async function run(options:{results?:unknown[];dataset?:unknown;freeze?:unknown;runName?:string}={}){
  const prefix=options.runName?`self-eval-500-${options.runName}`:'self-eval-500';
  await writeFile(resolve(root,'self-eval-500-questions.json'),JSON.stringify(options.dataset??dataset),'utf8');
  await writeFile(resolve(root,prefix+'-freeze.json'),JSON.stringify(options.freeze??freeze),'utf8');
  await writeFile(resolve(root,prefix+'-results.jsonl'),(options.results??rows).map(row=>JSON.stringify(row)).join('\n'),'utf8');
  const args=[...process.execArgv,script,`--output=${root}`,...(options.runName?[`--run=${options.runName}`]:[])];
  try{const {stdout}=await exec(process.execPath,args);return {code:0,report:JSON.parse(stdout)};}
  catch(error){const failure=error as {code:number;stdout:string};return {code:failure.code,report:JSON.parse(failure.stdout)};}
 }
 const complete=await run();
 assert.equal(complete.code,0);assert.equal(complete.report.questions,2);assert.equal(complete.report.completed,2);
 assert.deepEqual(complete.report.missingIds,[]);assert.equal(complete.report.datasetHashMatches,true);
 const interrupted=await run({results:rows.slice(0,1)});
 assert.equal(interrupted.code,1);assert.deepEqual(interrupted.report.missingIds,['synthetic-2']);
 const empty=await run({results:[]});
 assert.equal(empty.code,1);assert.deepEqual(empty.report.missingIds,records.map(q=>q.id));
 const duplicate=await run({results:[...rows,rows[0]]});
 assert.equal(duplicate.code,1);assert.equal(duplicate.report.duplicateIds,1);
 const unknown=await run({results:[...rows,{id:'synthetic-unknown'}]});
 assert.equal(unknown.code,1);assert.deepEqual(unknown.report.unknownIds,['synthetic-unknown']);
 const hashChanged=await run({freeze:{...freeze,datasetHash:'changed'}});
 assert.equal(hashChanged.code,1);assert.equal(hashChanged.report.datasetHashMatches,false);
 const snapshotChanged=await run({freeze:{...freeze,snapshotId:'changed'}});
 assert.equal(snapshotChanged.code,1);assert.equal(snapshotChanged.report.snapshotMatches,false);
 assert.deepEqual(snapshotChanged.report.mismatchedSnapshots,records.map(q=>q.id));
 const excessive=await run({results:rows.map(row=>({...row,response:{...row.response,observed:{...row.response.observed,generateCalls:2}}}))});
 assert.equal(excessive.code,1);assert.deepEqual(excessive.report.excessiveStages,records.map(q=>q.id));
 const repairedRoute=await run({results:rows.map(row=>({...row,response:{...row.response,observed:{...row.response.observed,routeCalls:2}}}))});
 assert.equal(repairedRoute.code,0);
 const excessiveRoute=await run({results:rows.map(row=>({...row,response:{...row.response,observed:{...row.response.observed,routeCalls:3}}}))});
 assert.equal(excessiveRoute.code,1);assert.deepEqual(excessiveRoute.report.excessiveStages,records.map(q=>q.id));
 const duplicateQuestions=await run({dataset:{...dataset,records:[records[0],records[0]]}});
 assert.equal(duplicateQuestions.code,1);assert.equal(duplicateQuestions.report.duplicateQuestionIds,1);
 // 独立 run 必须读自己的冻结与结果，不能误读缺题的 baseline。
 await run({results:[]});
 const independent=await run({runName:'synthetic-regression'});
 assert.equal(independent.code,0);assert.equal(independent.report.runName,'synthetic-regression');
 assert.equal(independent.report.completed,2);
});
