import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {StudioRag,ragStudioApiRoutes} from './rag-studio-api.js';

test('real HTTP knowledge management refuses unsafe writes and persists edits/history idempotently', {skip:!process.env.SCRM_RAG_DATABASE_URL},async()=>{
 const app=new StudioRag(process.env.SCRM_RAG_DATABASE_URL,{tenantId:'http-km-'+randomUUID(),courseId:'test',courseVersion:'v1',audience:'teacher'});
 const manager=app.management!;await manager.migrate();
 const id='合成qa';await manager.bootstrap([{id,kind:'qa',title:'合成问题',answer:'合成原答',text:'合成问题',lessonLabel:'',material:'',internalNotes:'',supplement:'',urls:[],issues:[],source:{file:'test.xlsx',sheet:'test',row:1},publication:'未发布',verification:'待核'}],'fixture');
 const route=ragStudioApiRoutes(()=>app)[0];
 assert('createHandler' in route && typeof route.createHandler==='function');
 const handler=await route.createHandler({} as never);
 const server=createServer(async(req,res)=>{
  try{
   let body='';for await(const c of req)body+=c;
   const url=`http://127.0.0.1:${(server.address() as {port:number}).port}${req.url}`;
   const headers=new Headers();for(const [k,v] of Object.entries(req.headers))if(v)headers.set(k,Array.isArray(v)?v.join(','):v);
   const c={req:{url,method:req.method,header:(n:string)=>headers.get(n)??undefined,text:async()=>body},header:(k:string,v:string)=>res.setHeader(k,v),json:(value:unknown,status=200)=>({value,status})};
   const result=await handler(c as never);const r=result as unknown as {status:number;value:unknown};res.writeHead(r.status,{'Content-Type':'application/json'}).end(JSON.stringify(r.value));
  }catch{res.writeHead(500).end('{}');}
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/internal/rag/v1`;
 const key=randomUUID();const edit={expectedRevision:1,patch:{answer:'修改合成答案'},note:'合成编辑测试'};
 const post=(op:string,body:unknown,extra:Record<string,string>={})=>fetch(base+`/materials/${encodeURIComponent(id)}/${op}`,{method:'POST',headers:{'Content-Type':'application/json','X-SCRM-RAG':'1','Idempotency-Key':key,...extra},body:JSON.stringify(body)});
 try{
  const list=await fetch(base+'/materials?kind=qa');assert.equal(list.status,200);assert.equal((await list.json()).items[0].status,'draft');
  assert.equal((await post('edit',edit,{'Origin':'https://untrusted.example'})).status,403);
  assert.equal((await post('edit',edit,{'X-SCRM-RAG':'0'})).status,403);
  assert.equal((await post('edit',{...edit,actor:'spoofed'})).status,400);
  assert.equal((await post('edit',edit)).status,200);assert.equal((await post('edit',edit)).status,200);
  const current=await manager.get(id);assert.equal(current.revision,2);assert.equal(current.answer,'修改合成答案');
  assert.equal((await post('edit',{...edit,patch:{answer:'other'}})).status,409);
  assert.equal((await post('publish',{expectedRevision:2,confirmPublish:true})).status,400);
  const history=await fetch(base+`/materials/${encodeURIComponent(id)}/history`);assert.equal(history.status,200);const data=await history.json();assert.equal(data.items.length,2);assert.equal(data.items[0].answer,'合成原答');assert.equal(data.audit.at(-1).actor,'studio-local');
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await app.close();}
});
