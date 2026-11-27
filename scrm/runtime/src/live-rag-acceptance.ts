import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {liveOutput} from './live-rag-prepare.js';

const cases=[
 {name:'qa',question:'我没有养过宠物，适不适合学习宠物带货？'},
 {name:'coach-guide',question:'学员担心自己不会操作、做不起来，想知道抖音带货权限怎么开通，我该怎样安抚并指导？'},
 {name:'docs',question:'3-1业务流程里，前8周和后续交付分别由谁负责？请依据文档说明，不要猜测。'},
];
const reports=[];
for(const item of cases){
 const response=await fetch('http://127.0.0.1:12089/api/answer',{method:'POST',headers:{'Content-Type':'application/json','X-SCRM-LIVE':'1','Idempotency-Key':randomUUID()},body:JSON.stringify({question:item.question,businessLine:'3-1',confirmModelCall:true}),signal:AbortSignal.timeout(70000)});
 const data=await response.json();
 const report={name:item.name,http:response.status,...data};reports.push(report);
 console.log(JSON.stringify({name:item.name,http:response.status,outcome:data.outcome,text:data.text,selected:data.selection?.sources,observed:data.observed,retrieval:data.retrieval,timings:data.timings,elapsedMs:data.elapsedMs,code:data.code,traceId:data.traceId}));
}
writeFileSync(resolve(liveOutput,'live-acceptance-results.json'),JSON.stringify(reports,null,2),'utf8');
