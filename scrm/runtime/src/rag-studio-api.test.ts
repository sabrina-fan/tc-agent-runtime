import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { StudioRag } from './rag-studio-api.js';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function productionCheck(code:string,extra:Record<string,string>={}){
 const env:Record<string,string>={};
 for(const name of ['PATH','SystemRoot','TEMP','TMP','NODE_OPTIONS'])if(process.env[name])env[name]=process.env[name]!;
 const result=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',code],{
  cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...env,NODE_ENV:'production',MASTRA_TELEMETRY_DISABLED:'1',MASTRA_OFFLINE:'1',...extra},encoding:'utf8',timeout:30000,
 });
 assert.equal(result.status,0,`${result.error??''}\n${result.stdout}\n${result.stderr}`);
}

test('production 管理入口拒绝缺失数据库和材料路径，不加载开发 env',()=>{
 productionCheck(`
  import assert from 'node:assert/strict';
  import {initializeStudioKnowledge,StudioRag,closeStudioRag} from './src/rag-studio-api.ts';
  assert.throws(()=>new StudioRag(),/SCRM_RAG_DATABASE_URL_REQUIRED/);
  await assert.rejects(initializeStudioKnowledge(),/SCRM_RAG_DATABASE_URL_REQUIRED/);
  process.env.SCRM_RAG_DATABASE_URL='postgresql://fixture:fixture@127.0.0.1:1/scrm_rag';
  for(const name of ['SCRM_REPLY_POLICY_FILE','SCRM_GUIDE_MATERIALS_FILE','SCRM_GUIDE_MANIFEST_FILE']){
   await assert.rejects(initializeStudioKnowledge(),/UNIFIED_REPLY_RESOURCE_CONFIG_REQUIRED/);
   process.env[name]='fixture.json';
  }
  await closeStudioRag();
 `);
});

test('production createNodeServer 禁用 dev 仍通过真实 HTTP 提供 Studio HTML 和静态资源',()=>{
 productionCheck(`
  import assert from 'node:assert/strict';
  import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
  import {tmpdir} from 'node:os';
  import {resolve} from 'node:path';
  import {Mastra} from '@mastra/core/mastra';
  import {createNodeServer} from '@mastra/deployer/server';
  const directory=mkdtempSync(resolve(tmpdir(),'scrm-studio-static-'));
  process.env.MASTRA_STUDIO_PATH=directory;
  mkdirSync(resolve(directory,'assets'));
  writeFileSync(resolve(directory,'index.html'),'<!doctype html><title>synthetic-production-studio</title><script src="/assets/app.js"></script>');
  writeFileSync(resolve(directory,'assets/app.js'),'globalThis.syntheticStudio=true;');
  const mastra=new Mastra({server:{host:'127.0.0.1',port:0,handleShutdownSignals:false}});
  let server;
  try{
   server=await createNodeServer(mastra,{tools:{},studio:true,isDev:false});
   if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
   const base='http://127.0.0.1:'+server.address().port;
   const html=await fetch(base+'/agents');
   assert.equal(html.status,200);assert.match(html.headers.get('content-type'),/text\\/html/);
   assert.match(await html.text(),/synthetic-production-studio/);
   const asset=await fetch(base+'/assets/app.js');
   assert.equal(asset.status,200);assert.equal(await asset.text(),'globalThis.syntheticStudio=true;');
   const debug=await fetch(base+'/api/nonexistent');
   assert.equal(debug.status,404);assert(! (await debug.text()).includes('stack'));
  }finally{
   if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
   await mastra.shutdown();rmSync(directory,{recursive:true,force:true});
  }
 `);
});

test('production 模型凭据不回退 home，仍支持显式环境和私密文件',()=>{
 const directory=mkdtempSync(resolve(tmpdir(),'scrm-production-credentials-'));
 try{
  const restrict=(file:string)=>{
   if(process.platform==='win32')execFileSync('icacls.exe',[file,'/inheritance:r','/grant:r',`${userInfo().username}:F`],{stdio:'pipe'});
  };
  for(const relative of ['.config/scrm-agent-runtime','.codex/skills/ai-relay']){
   mkdirSync(resolve(directory,relative),{recursive:true});
   writeFileSync(resolve(directory,relative,'secrets.env'),'BAILIAN_API_KEY=synthetic-home\nDEEPSEEK_API_KEY=synthetic-home\n',{mode:0o600});
   restrict(resolve(directory,relative,'secrets.env'));
  }
  const explicit=resolve(directory,'explicit.env');
  writeFileSync(explicit,'BAILIAN_API_KEY=synthetic-file\nDEEPSEEK_API_KEY=synthetic-file\n',{mode:0o600});
  restrict(explicit);
  productionCheck(`
   import assert from 'node:assert/strict';
   import {configuredRoutes,credentialFor} from './src/config.ts';
   for(const route of configuredRoutes()){
    assert.throws(()=>credentialFor(route),/MODEL_CREDENTIAL_MISSING/);
    process.env[route.credential]='synthetic-env';
    assert.equal(credentialFor(route),'synthetic-env');
    delete process.env[route.credential];
   }
   process.env.SCRM_SECRETS_FILE=process.env.FIXTURE_FILE;
   process.env.SCRM_RELAY_SECRETS_FILE=process.env.FIXTURE_FILE;
   for(const route of configuredRoutes())assert.equal(credentialFor(route),'synthetic-file');
   delete process.env.SCRM_SECRETS_FILE;delete process.env.SCRM_RELAY_SECRETS_FILE;
   for(const mode of ['development','test']){
    process.env.NODE_ENV=mode;
    for(const route of configuredRoutes())assert.equal(credentialFor(route),'synthetic-home');
   }
  `,{HOME:directory,USERPROFILE:directory,FIXTURE_FILE:explicit});
 }finally{rmSync(directory,{recursive:true,force:true});}
});
import { KnowledgeOperations } from './knowledge-operations.js';

test('knowledge operations replay success and failure without repeating work in the same process',async()=>{
 const operations=new KnowledgeOperations();let calls=0;
 const work=async()=>{calls++;return {saved:true};};
 const a=await operations.execute('key',{id:'test'},work);const b=await operations.execute('key',{id:'test'},work);assert.strictEqual(a,b);assert.equal(calls,1);
 await assert.rejects(operations.execute('key',{id:'another'},work),{code:'IDEMPOTENCY_CONFLICT'});
 const fail=async()=>{calls++;throw new Error('fixture');};await assert.rejects(operations.execute('failed',{id:'test'},fail));await assert.rejects(operations.execute('failed',{id:'test'},fail));assert.equal(calls,2);
});

test('Studio overview clearly reports unconfigured mode without credentials',async()=>{
 const app=new StudioRag();try{const o=await app.overview();assert.equal(o.configured,false);assert.equal(o.publication.published,0);assert.equal(o.limits.childChars,350);assert(!JSON.stringify(o).includes('postgresql://'));await assert.rejects(app.answer({question:'问',confirmModelCall:true},randomUUID()),{code:'RAG_NOT_CONFIGURED'});}finally{await app.close();}
});
test('Studio real database scope is isolated and empty knowledge never calls paid model', {skip:!process.env.SCRM_RAG_DATABASE_URL},async()=>{
 const app=new StudioRag(process.env.SCRM_RAG_DATABASE_URL,{tenantId:'studio-test-'+randomUUID(),courseId:'isolated',courseVersion:'v1',audience:'teacher'});
 try{
 await app.management!.migrate();
 const o=await app.overview();assert.equal(o.configured,true);assert.deepEqual(o.publication,{draft:0,approved:0,published:0,withdrawn:0});
 const key=randomUUID();const body={question:'合成问题',confirmModelCall:true};const answer=await app.answer(body,key) as any;
 assert.equal(answer.rag.outcome,'clarification');assert.deepEqual(answer.rag.sources,[]);assert(!JSON.stringify(answer).includes('scopeFingerprint'));assert(!JSON.stringify(answer).includes('childId'));assert.equal(answer.usage,undefined);
 assert.strictEqual(await app.answer(body,key),answer);
 await assert.rejects(app.answer({...body,question:'另一个问题'},key),{code:'IDEMPOTENCY_CONFLICT'});
 await assert.rejects(app.answer({question:'问',confirmModelCall:false},randomUUID()));
 await assert.rejects(app.answer(body,'invalid'));
 }finally{await app.close();}
});
