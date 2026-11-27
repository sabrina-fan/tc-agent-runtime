import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import type { RagDocument } from './rag-document.js';
import { RagModels } from './rag-model.js';
import { RagStore } from './rag-store.js';
import type { RagEvidence, RagScope } from './rag-store.js';
import { budgetParents, rankBm25, reciprocalRankFusion, RagRetrieval, tokenizeBm25, toPublicRagResult } from './rag-retrieval.js';

const child = (id: string, parentText = '完整父块。', parentId = 'p-' + id): RagEvidence => ({
  childId:id, parentId, text:'蓝星班账号规则。', parentText, sourceId:'原始/合成来源', version:'v1', title:'合成标题', locator:'row:1',
});

test('中文用 Unicode 汉字双字 gram 而非词典；拉丁词和数字独立，标点不跨越，扩展汉字不拆代理对', () => {
  assert.deepEqual(tokenizeBm25('账号名称，蓝星班 A/B Café123 42 𠀀好学 单'), ['账号','号名','名称','蓝星','星班','a','b','café','123','42','𠀀好','好学','单']);
  assert.deepEqual(tokenizeBm25('AI AI\n2026，！🙂'), ['ai','ai','2026']);
});

test('BM25 用完整授权集合的 df/avgdl，固定 k1=1.2 b=.75，包含无关键词文档和重复词频', () => {
  const corpus = [{childId:'a',text:'alpha alpha beta'}, {childId:'b',text:'alpha'}, {childId:'c',text:'beta gamma delta epsilon'}];
  const ranked = rankBm25(corpus,'alpha alpha');
  const idf = Math.log(1 + 1.5 / 2.5);
  assert.deepEqual(ranked.map(x=>x.childId),['b','a']);
  assert(Math.abs(ranked[1].bm25Score - idf * 4.4 / (2 + 1.2 * (.25 + .75 * 3 / (8/3)))) < 1e-12);
  assert(Math.abs(ranked[0].bm25Score - idf * 2.2 / (1 + 1.2 * (.25 + .75 / (8/3)))) < 1e-12);
  assert.notEqual(rankBm25(corpus.slice(0,2),'alpha')[0].bm25Score, ranked[0].bm25Score);
  assert.deepEqual(rankBm25(corpus,'不存在'),[]);
  assert.deepEqual(rankBm25([], 'alpha'),[]);
  assert.deepEqual(rankBm25([{childId:'empty',text:'🙂！'}],'🙂'),[]);
});

test('BM25 中文有意义的双字匹配与稳定 childId 同分顺序，不把同一单字当完整匹配', () => {
  const corpus = [{childId:'z',text:'账号规则'}, {childId:'a',text:'账号规则'}, {childId:'none',text:'账本号码'}];
  assert.deepEqual(rankBm25(corpus,'账号').map(x=>x.childId),['a','z']);
  assert.deepEqual(corpus.map(x=>x.childId),['z','a','none']);
});

test('RRF 按 childId 而非相同正文去重，列表重复项不多计票、不挤占有效 rank，跨列表合票', () => {
  const a = {childId:'a',text:'相同正文',score:0.0001};
  const b = {childId:'b',text:'相同正文',score:999};
  const c = {childId:'c',text:'其他正文',score:1};
  const fused = reciprocalRankFusion([[a,a,b],[c,a]]);
  assert.deepEqual(fused.map(x=>x.childId),['a','c','b']);
  assert.equal(fused[0].rrfScore,1/61+1/62);
  assert.equal(fused[2].rrfScore,1/62);
  assert.deepEqual(reciprocalRankFusion([[b],[a]]).map(x=>x.childId),['a','b']);
  assert.deepEqual(reciprocalRankFusion([]),[]);
});

test('父预算恰好 8000 UTF8 字节可用，保留完整关键后缀；同父块只计一次', () => {
  const text = '汉'.repeat(2664) + 'suffix!!';
  assert.equal(Buffer.byteLength(text,'utf8'),8000);
  const first = child('a',text);
  const budget = budgetParents([first,child('duplicate',text,first.parentId)]);
  assert.equal(budget.evidenceBytes,8000);
  assert.deepEqual(budget.parents,[first]);
  assert(budget.parents[0].parentText.endsWith('suffix!!'));
  assert.deepEqual(budget.warnings,[]);
});

test('超长父块跳过并 warning，不剪掉否定后缀；累计不合预算的跳过后继续尝试较小块', () => {
  const huge = child('huge','汉'.repeat(3000)+'不得操作');
  const first = child('first','a'.repeat(7990));
  const noRoom = child('no-room','汉'.repeat(4));
  const last = child('last','禁止');
  const budget = budgetParents([huge,first,noRoom,last]);
  assert.deepEqual(budget.parents.map(x=>x.childId),['first','last']);
  assert.equal(budget.evidenceBytes,7996);
  assert.deepEqual(budget.warnings,[{code:'RAG_PARENT_TOO_LARGE',parentId:huge.parentId},{code:'RAG_PARENT_BUDGET_EXCEEDED',parentId:noRoom.parentId}]);
  assert.equal(huge.parentText,'汉'.repeat(3000)+'不得操作');
});

test('父块上限为四块，预算独立于 UTF16/code point 字符数，空集合安全返回', () => {
  const budget = budgetParents(['a','b','c','d','e'].map(id=>child(id,'🙂')));
  assert.equal(budget.parents.length,4);
  assert.equal(budget.evidenceBytes,16);
  assert.deepEqual(budget.warnings,[{code:'RAG_PARENT_COUNT_LIMIT',parentId:'p-e'}]);
  assert.deepEqual(budgetParents([]),{parents:[],warnings:[],evidenceBytes:0});
});

test('取消在纯逻辑入口和预算循环内均拒绝，不返回部分证据或泄露 abort reason', () => {
  const aborted = AbortSignal.abort(new Error('合成敏感取消原因'));
  for (const run of [()=>rankBm25([], '问',aborted),()=>reciprocalRankFusion([],aborted),()=>budgetParents([],aborted)]) {
    assert.throws(run,{code:'RAG_ABORTED',message:'RAG_ABORTED'});
  }
  const controller = new AbortController();
  const record = child('abort');
  Object.defineProperty(record,'parentText',{get() { controller.abort(); return '不应返回'; }});
  assert.throws(()=>budgetParents([record],controller.signal),{code:'RAG_ABORTED'});
});

test('retrieve 预取消或无效问题不访问 DB 或模型；模型支持结构化 Pick 注入', async () => {
  const store = new RagStore('postgresql://synthetic@127.0.0.1:12088/scrm_rag');
  const models: Pick<RagModels,'embed'|'rerank'> = {
    embed: async () => { throw new Error('不得调用付费模型'); },
    rerank: async () => { throw new Error('不得调用付费模型'); },
  };
  const retrieval = new RagRetrieval(store,models);
  const scope: RagScope = {tenantId:'synthetic',courseId:'c',courseVersion:'v1',audience:'teacher'};
  try {
    await assert.rejects(retrieval.retrieve(scope,'问题',AbortSignal.abort()),{code:'RAG_ABORTED'});
    await assert.rejects(retrieval.retrieve(scope,'   '));
    await assert.rejects(retrieval.retrieve(scope,'问'.repeat(4001)));
  } finally { await store.close(); }
});

// 仅模拟付费 provider 的 HTTP 边界；存储、SQL、RagModels 和召回管线均为真实实现。
async function provider(t: TestContext) {
  const requests: {path:string;body:any}[] = [];
  let onEmbedding = async () => {};
  let onRerank = async () => {};
  const failures: unknown[] = [];
  const server = createServer(async (request,response)=>{
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({path:request.url!,body});
      let result: unknown;
      if (request.url?.includes('text-embedding')) {
        await onEmbedding();
        const vector = Array<number>(1024).fill(0); vector[0]=1;
        result = {output:{embeddings:[{text_index:0,embedding:vector}]},usage:{total_tokens:7}};
      } else {
        await onRerank();
        result = {output:{results:body.input.documents.map((text:string,index:number)=>({index,relevance_score:text.includes('超长标记') ? .003 : text.includes('关键后缀') ? .002 : .001}))},usage:{total_tokens:13}};
      }
      response.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result));
    } catch(error) { failures.push(error); response.writeHead(500).end(); }
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  t.after(async()=>{
    await new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});
    assert.deepEqual(failures,[]);
  });
  return {
    requests,
    models:new RagModels({baseURL:`http://127.0.0.1:${address.port}`,apiKey:'synthetic-test-only',allowLocalTest:true}),
    onEmbedding(fn:()=>Promise<void>) { onEmbedding=fn; },
    onRerank(fn:()=>Promise<void>) { onRerank=fn; },
  };
}

test('真实 DB 混合召回：完整父块/本地引用/低分仅排序/usage/撤回复查/取消/空集合不重排', {skip:!process.env.SCRM_RAG_DATABASE_URL}, async t=>{
  const store = new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
  const scope: RagScope = {tenantId:'synthetic-retrieval-'+randomUUID(),courseId:'c',courseVersion:'v1',audience:'teacher'};
  const model = 'qwen3.7-text-embedding';
  const doc: RagDocument = {...scope,sourceId:'synthetic/unsafe 原始来源',version:'v1',title:'合成测试',kind:'markdown',publication:'approved',blocks:[
    {heading:'',locator:'row:huge',text:'超长标记'+'汉'.repeat(3000)+'绝对不得立即操作。'},
    {heading:'',locator:'row:key',text:'蓝星班账号规则。'+'🙂'.repeat(600)+'关键后缀：未确认前不得修改。'},
    ...['甲','乙','丙','丁'].map(id=>({heading:'',locator:'row:'+id,text:'蓝星班账号补充规则'+id+'。'})),
  ]};
  const fixture = await provider(t);
  try {
    await store.migrate();
    const ingested = await store.ingest(doc,{parentChars:8000,childChars:600,overlapChars:80});
    const vector = Array<number>(1024).fill(0); vector[0]=1;
    await store.saveEmbeddings(ingested.documentKey,model,ingested.children.map(ch=>({childId:ch.childId,vector})));
    await store.publish(scope,doc.sourceId,doc.version,model,{actorId:'synthetic-reviewer',confirmed:true});
    const retrieval = new RagRetrieval(store,fixture.models);
    const result = await retrieval.retrieve(scope,'蓝星班账号');
    assert.equal(result.stats.corpusChildren,ingested.children.length);
    assert.equal(result.stats.vectorCandidates,ingested.children.length);
    assert.equal(result.stats.fusedCandidates,ingested.children.length);
    assert.equal(result.candidates.length,ingested.children.length);
    assert(result.candidates.every(x=>x.rerankScore < .01), '极低重排分也只是排序，不硬编码过滤');
    assert.equal(result.sources.length,4);
    assert(result.sources.some(x=>x.parentText.endsWith('关键后缀：未确认前不得修改。')));
    assert(result.sources.every(x=>!x.parentText.includes('超长标记')));
    assert(result.warnings.some(x=>x.code==='RAG_PARENT_TOO_LARGE'));
    assert(result.warnings.some(x=>x.code==='RAG_PARENT_COUNT_LIMIT'));
    assert.equal(result.stats.evidenceBytes,result.sources.reduce((n,x)=>n+Buffer.byteLength(x.parentText,'utf8'),0));
    assert(result.stats.evidenceBytes<=8000);
    assert.deepEqual(result.sources.map(x=>x.sourceId),['s1','s2','s3','s4']);
    assert.equal(new Set(result.sources.map(x=>x.referenceId)).size,4);
    for (const source of result.sources) {
      assert.match(source.referenceId,/^[a-f0-9]{64}$/);
      assert.equal(source.originSourceId,doc.sourceId);
      assert.equal(source.version,'v1');
      assert.equal(source.title,doc.title);
      assert(source.excerpt.length<=1000);
      assert(ingested.parents.some(parent=>parent.parentId===source.parentId && parent.text===source.parentText));
    }
    const publicResult=toPublicRagResult(result);
    assert(publicResult.sources.every(x=>!('parentText' in x)));
    assert(!('candidates' in publicResult));
    assert.equal(result.stats.embedding?.totalTokens,7);
    assert.equal(result.stats.rerank?.totalTokens,13);
    assert.equal(result.stats.embedding?.model,model);
    assert.equal(result.stats.rerank?.model,'qwen3.7-text-rerank');
    assert(Number.isInteger(result.stats.embedding?.elapsedMs) && result.stats.embedding!.elapsedMs>=0);
    assert(Number.isInteger(result.stats.rerank?.elapsedMs) && result.stats.rerank!.elapsedMs>=0);
    const repeated = await retrieval.retrieve(scope,'蓝星班账号');
    assert.deepEqual(repeated.sources.map(x=>x.referenceId),result.sources.map(x=>x.referenceId));
    const beforeEmpty = fixture.requests.length;
    const empty = await retrieval.retrieve({...scope,courseId:'not-visible'},'蓝星班账号');
    assert.deepEqual(empty.sources,[]); assert.deepEqual(empty.candidates,[]);
    assert.equal(empty.stats.embedding,null); assert.equal(empty.stats.rerank,null);
    assert.equal(fixture.requests.length,beforeEmpty,'无候选不调用重排，也无需 embedding');
    for (const phase of ['embedding','rerank'] as const) {
      const controller = new AbortController();
      const abort = async()=>{controller.abort(new Error('合成私密取消原因'));};
      if(phase==='embedding') fixture.onEmbedding(abort); else fixture.onRerank(abort);
      const before = fixture.requests.length;
      await assert.rejects(retrieval.retrieve(scope,'蓝星班账号',controller.signal),{code:'RAG_ABORTED'});
      assert.equal(fixture.requests.length-before,phase==='embedding'?1:2);
      fixture.onEmbedding(async()=>{}); fixture.onRerank(async()=>{});
    }
    // 撤回发生在真实 provider 已收到候选之后，旧命中不能回填父块。
    fixture.onRerank(async()=>{await store.withdraw(scope,doc.sourceId,doc.version,'synthetic-during-rerank');});
    const withdrawn = await retrieval.retrieve(scope,'蓝星班账号');
    assert.deepEqual(withdrawn.sources,[]); assert.deepEqual(withdrawn.candidates,[]);
    assert.deepEqual(withdrawn.warnings,[{code:'RAG_CANDIDATES_NO_LONGER_VISIBLE'}]);
    assert.equal(withdrawn.stats.revalidatedCandidates,0);
    assert.equal(withdrawn.stats.rerank?.totalTokens,13);
    assert.equal(withdrawn.stats.evidenceBytes,0);
    assert(fixture.requests.filter(x=>x.path.includes('text-rerank')).every(x=>x.body.input.documents.length<=40));
  } finally {
    try { await store.withdraw(scope,doc.sourceId,doc.version,'synthetic-cleanup').catch(error=>{if(error.code!=='SOURCE_NOT_VISIBLE') throw error;}); }
    finally { await store.close(); }
  }
});
