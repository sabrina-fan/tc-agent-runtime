import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { RagStore, RAG_MAX_PUBLISHED_CHILDREN } from './rag-store.js';
import type { RagDocument } from './rag-document.js';

test('database configuration cannot override loopback or leak secrets on malformed URLs', () => {
  for (const url of ['postgresql://127.0.0.1/scrm_rag?host=example.invalid', 'postgresql://u:synthetic-password@127.0.0.1:bad/scrm_rag']) {
    assert.throws(() => new RagStore(url), error => {
      assert(error instanceof Error); assert.equal(error.message, 'RAG_DATABASE_NOT_LOCAL_DEDICATED');
      assert(!JSON.stringify(error).includes('synthetic-password')); return true;
    });
  }
});

test('真实 pgvector link 仅从授权 payload 返回，URL 不进入 embedding，撤回、删除及恶意 payload 均不可见', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async () => {
  const store = new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
  // 仅修改本测试随机 tenant 下的合成记录，不访问分享链接或真实资料。
  const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => {
    query(sql: string, values: unknown[]): Promise<{rows: Record<string, unknown>[]} >; end(): Promise<void>;
  } };
  const pool = new Pool({connectionString:process.env.SCRM_RAG_DATABASE_URL});
  const scope = {tenantId:'synthetic-link-'+randomUUID(),courseId:'fixture-course',courseVersion:'fixture-v1',audience:'teacher' as const};
  const model = 'qwen3.7-text-embedding';
  const vector = Array<number>(1024).fill(0); vector[0] = 1;
  const doc: Extract<RagDocument,{kind:'link'}> = {...scope,sourceId:'visible',version:'v1',title:'合成链接标题',publication:'approved',kind:'link',
    link:{label:'合成练习文档',url:'https://synthetic.feishu.cn:443/docx/Synthetic%2fOnly?view=ReadOnly&name=%E5%90%88%E6%88%90',shareApproved:true,verification:'unverified'},
    blocks:[{heading:'适用问题',locator:'synthetic:row:1',text:'如何进行合成练习？本资料适用于合成课程练习，不包含链接正文。'.repeat(65)},
      {heading:'另一问题',locator:'synthetic:row:2',text:'合成练习适用范围与标题描述。'}]};
  const documents: RagDocument[] = [doc,
    {...doc,sourceId:'not-share-approved',link:{...doc.link,shareApproved:false}},
    {...doc,sourceId:'verified',link:{...doc.link,verification:'verified',url:'https://www.kdocs.cn/l/SyntheticOnly'}},
    {...doc,sourceId:'draft-only'}, {...doc,sourceId:'not-indexed'}, {...doc,sourceId:'flash-only'},
    {...scope,sourceId:'no-link',version:'v1',title:'合成无链接资料',publication:'approved',kind:'markdown',blocks:[{heading:'',locator:doc.link.url,text:'标题中的 URL 不能被猜为分享链接 '+doc.link.url}]},
  ];
  for (const change of [{tenantId:scope.tenantId+'-other'},{courseId:'other'},{courseVersion:'other'},{audience:'student' as const}]) documents.push({...doc,...change,sourceId:'scope-decoy'});
  const ids = new Map<string,string[]>();
  let documentKey = '';
  try {
    await store.migrate();
    for (const input of documents) {
      const record = await store.ingest(input);
      const childIds = record.children.map(child=>child.childId);
      ids.set(input.sourceId === 'scope-decoy' ? 'decoy-'+input.tenantId+input.courseId+input.courseVersion+input.audience : input.sourceId,childIds);
      if (input.sourceId === 'visible') documentKey = record.documentKey;
      if (input.kind === 'link') {
        for (const chunk of [...record.parents,...record.children]) {
          assert(!/https?:|feishu\.cn|kdocs\.cn/i.test(chunk.text));
          assert(!chunk.text.includes(input.link.url));
        }
      }
      if (input.sourceId === 'not-indexed') continue;
      const indexedModel = input.sourceId === 'flash-only' ? 'qwen3.7-text-embedding-flash' : model;
      // 本地合成向量，不调用 embedding API；text 是实际将用于 embedding 的完整字符串。
      await store.saveEmbeddings(record.documentKey,indexedModel,record.children.map(child=>({childId:child.childId,vector})));
      if (input.sourceId !== 'draft-only') await store.publish({tenantId:input.tenantId,courseId:input.courseId,courseVersion:input.courseVersion,audience:input.audience},input.sourceId,input.version,indexedModel,{actorId:'synthetic-reviewer',confirmed:true});
    }
    const children = ids.get('visible')!;
    assert(children.length > 3 && children.length < 40);
    assert.deepEqual(await store.getPublishedLinksByChildIds(scope,model,[]),[]);
    assert.deepEqual(await store.getPublishedLinksByChildIds(scope,model,['child_missing']),[]);
    const links = await store.getPublishedLinksByChildIds(scope,model,[...children,children[0]]);
    const evidence = await store.getPublishedChildrenByIds(scope,model,children);
    assert.deepEqual(links,evidence.map(child=>({childId:child.childId,parentId:child.parentId,sourceId:doc.sourceId,version:doc.version,link:doc.link})));
    assert.equal(links.length,children.length,'一份文档的 link 适用于全部子块，包括多个 block 和 parent');
    assert(new Set(links.map(link=>link.parentId)).size > 1);
    const stored = await pool.query('SELECT payload FROM rag_documents WHERE document_key=$1 AND tenant_id=$2',[documentKey,scope.tenantId]);
    assert.deepEqual(stored.rows[0].payload,doc,'原 URL 包括 :443、编码和查询大小写均原样保存');
    for (const change of [{tenantId:'other'},{courseId:'other'},{courseVersion:'other'},{audience:'student' as const}]) {
      assert.deepEqual(await store.getPublishedLinksByChildIds({...scope,...change},model,children),[]);
    }
    assert.deepEqual(await store.getPublishedLinksByChildIds(scope,'qwen3.7-text-embedding-flash',children),[]);
    for (const [key,childIds] of ids) {
      if (['visible','verified'].includes(key)) continue;
      assert.deepEqual(await store.getPublishedLinksByChildIds(scope,model,childIds),[],key);
    }
    const verified = await store.getPublishedLinksByChildIds(scope,model,ids.get('verified')!);
    assert(verified.length > 0 && verified.every(item=>item.link.verification === 'verified'));
    assert((await store.getPublishedChildrenByIds(scope,model,ids.get('not-share-approved')!)).length > 0,'未允许分享只隐藏链接，不改变原有资料授权');
    const controller = new AbortController(); controller.abort();
    await assert.rejects(store.getPublishedLinksByChildIds(scope,model,children,controller.signal),{code:'RAG_ABORTED'});
    await assert.rejects(store.getPublishedLinksByChildIds(scope,model,Array(41).fill(children[0])));
    await assert.rejects(store.getPublishedLinksByChildIds(scope,model,['']));
    await assert.rejects(store.getPublishedLinksByChildIds(scope,'invalid' as typeof model,children),{code:'EMBEDDING_MODEL_INVALID'});
    const {link:_link,...missingLink} = doc;
    for (const payload of [missingLink,{...doc,link:{...doc.link,url:'https://evil.invalid/docx/x'}},
      {...doc,link:{...doc.link,url:'https://synthetic.feishu.cn/docx/x?token=synthetic'}},
      {...doc,link:{...doc.link,shareApproved:'true'}},{...doc,link:{...doc.link,verification:'trusted'}},
      {...doc,publication:'withdrawn'},{...doc,tenantId:'other'},{...doc,sourceId:'other'},{...doc,version:'other'}]) {
      await pool.query('UPDATE rag_documents SET payload=$1::jsonb WHERE document_key=$2 AND tenant_id=$3',[JSON.stringify(payload),documentKey,scope.tenantId]);
      assert.deepEqual(await store.getPublishedLinksByChildIds(scope,model,children),[],'损坏 payload 必须关闭式拒绝');
    }
    await pool.query('UPDATE rag_documents SET payload=$1::jsonb WHERE document_key=$2 AND tenant_id=$3',[JSON.stringify(doc),documentKey,scope.tenantId]);
    assert.equal((await store.getPublishedLinksByChildIds(scope,model,children)).length,children.length);
    await pool.query('DELETE FROM rag_embeddings WHERE document_key=$1 AND child_id=$2 AND model=$3 AND document_key IN (SELECT document_key FROM rag_documents WHERE tenant_id=$4)',[documentKey,children[0],model,scope.tenantId]);
    assert.deepEqual(await store.getPublishedLinksByChildIds(scope,model,[children[0]]),[],'已发布但索引被删除的 child 不可返回链接');
    assert.equal((await store.getPublishedLinksByChildIds(scope,model,children)).length,children.length-1);
    await store.withdraw(scope,doc.sourceId,doc.version,'synthetic-reviewer');
    assert.deepEqual(await store.getPublishedLinksByChildIds(scope,model,children),[]);
    // 删除另一份合成文档，验证查询不能复用之前返回的 payload。
    const deletedInput = {...doc,sourceId:'deleted'};
    documents.push(deletedInput);
    const deleted = await store.ingest(deletedInput);
    await store.saveEmbeddings(deleted.documentKey,model,deleted.children.map(child=>({childId:child.childId,vector})));
    await store.publish(scope,'deleted','v1',model,{actorId:'synthetic-reviewer',confirmed:true});
    const deletedIds = deleted.children.map(child=>child.childId);
    assert((await store.getPublishedLinksByChildIds(scope,model,deletedIds)).length > 0);
    for (const table of ['rag_embeddings','rag_children','rag_parents','rag_publication_audit','rag_documents']) {
      await pool.query(`DELETE FROM ${table} WHERE document_key=$1 AND document_key IN (SELECT document_key FROM rag_documents WHERE tenant_id=$2)`,[deleted.documentKey,scope.tenantId]);
    }
    assert.deepEqual(await store.getPublishedLinksByChildIds(scope,model,deletedIds),[]);
  } finally {
    try {
      for (const input of documents) await store.withdraw({tenantId:input.tenantId,courseId:input.courseId,courseVersion:input.courseVersion,audience:input.audience},input.sourceId,input.version,'synthetic-cleanup').catch(error=>{
        if (error.code !== 'SOURCE_NOT_VISIBLE') throw error;
      });
    } finally { await Promise.all([store.close(),pool.end()]); }
  }
});

// Explicit integration mode, requires a dedicated local scrm_rag database.
test('real pgvector keeps drafts private, filters scopes and models, preserves versions and withdraws sources', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async () => {
  const store = new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
  const scope = { tenantId: 'synthetic-' + randomUUID(), courseId: 'fixture-course', courseVersion: 'fixture-v1', audience: 'teacher' as const };
  const doc: RagDocument = { ...scope, sourceId:'fixture-source',version:'v1',title:'合成课程',kind:'qa',publication:'approved',blocks:[{heading:'基础规则',locator:'synthetic:row:1',qa:{question:'蓝星班准备什么？',answer:'蓝星班准备账号名称与简介。'}}] };
  const v = Array(1024).fill(0); v[0]=1;
  try {
    await store.migrate();
    const ingested = await store.ingest(doc); assert(ingested.children.length>0);
    const saved = ingested.children.map(ch=>({childId:ch.childId,vector:v}));
    await store.saveEmbeddings(ingested.documentKey,'qwen3.7-text-embedding',saved);
    assert.deepEqual(await store.search(scope,'qwen3.7-text-embedding',v),[]);
    await store.publish(scope,doc.sourceId,doc.version,'qwen3.7-text-embedding',{actorId:'synthetic-reviewer',confirmed:true});
    const hits=await store.search(scope,'qwen3.7-text-embedding',v); assert.equal(hits.length,ingested.children.length); assert.equal(hits[0].sourceId,doc.sourceId); assert(hits[0].parentText.includes('账号名称'));
    assert.deepEqual(await store.search({...scope,tenantId:'other'},'qwen3.7-text-embedding',v),[]);
    assert.deepEqual(await store.search({...scope,audience:'student'},'qwen3.7-text-embedding',v),[]);
    assert.deepEqual(await store.search({...scope,courseVersion:'v2'},'qwen3.7-text-embedding',v),[]);
    assert.deepEqual(await store.search(scope,'qwen3.7-text-embedding-flash',v),[]);
    assert.equal((await store.ingest(doc)).reused,true);
    await assert.rejects(store.ingest({...doc,publication:'draft'}),{code:'SOURCE_VERSION_CONFLICT'});
    await assert.rejects(store.ingest({...doc,title:'different same version'}),{code:'SOURCE_VERSION_CONFLICT'});
    await assert.rejects(store.saveEmbeddings(ingested.documentKey,'qwen3.7-text-embedding',saved),{code:'DOCUMENT_NOT_DRAFT'});
    const next=await store.ingest({...doc,version:'v2'}); await store.saveEmbeddings(next.documentKey,'qwen3.7-text-embedding',next.children.map(ch=>({childId:ch.childId,vector:v})));
    await assert.rejects(store.publish(scope,doc.sourceId,'v2','qwen3.7-text-embedding',{actorId:'synthetic-reviewer',confirmed:true}),{code:'SOURCE_PUBLICATION_CONFLICT'});
    await store.withdraw(scope,doc.sourceId,doc.version,'synthetic-reviewer'); assert.deepEqual(await store.search(scope,'qwen3.7-text-embedding',v),[]);
    await store.publish(scope,doc.sourceId,'v2','qwen3.7-text-embedding',{actorId:'synthetic-reviewer',confirmed:true});
    assert.equal((await store.search(scope,'qwen3.7-text-embedding',v))[0].version,'v2');
    await store.withdraw(scope,doc.sourceId,'v2','synthetic-reviewer');
    const draft=await store.ingest({...doc,sourceId:'draft-source',publication:'draft'});
    await store.saveEmbeddings(draft.documentKey,'qwen3.7-text-embedding',draft.children.map(ch=>({childId:ch.childId,vector:v})));
    await assert.rejects(store.publish(scope,'draft-source','v1','qwen3.7-text-embedding',{actorId:'synthetic-reviewer',confirmed:true}),{code:'SOURCE_NOT_APPROVED'});
    assert.deepEqual(await store.search(scope,'qwen3.7-text-embedding',v),[]);
    // Equivalent scope objects with different property insertion order must share publication identity.
    const raceId='race-source';
    for(const version of ['race-v1','race-v2']) {
      const record=await store.ingest({...doc,sourceId:raceId,version});
      await store.saveEmbeddings(record.documentKey,'qwen3.7-text-embedding',record.children.map(ch=>({childId:ch.childId,vector:v})));
    }
    const reordered={audience:scope.audience,courseVersion:scope.courseVersion,courseId:scope.courseId,tenantId:scope.tenantId};
    const race=await Promise.allSettled([
      store.publish(scope,raceId,'race-v1','qwen3.7-text-embedding',{actorId:'synthetic-reviewer',confirmed:true}),
      store.publish(reordered,raceId,'race-v2','qwen3.7-text-embedding',{actorId:'synthetic-reviewer',confirmed:true}),
    ]);
    assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
    const visible=await store.search(scope,'qwen3.7-text-embedding',v);
    assert.equal(new Set(visible.map(x=>x.version)).size,1);
    for(const version of ['race-v1','race-v2']) await store.withdraw(scope,raceId,version,'synthetic-reviewer');
  } finally {
    for (const [sourceId, versions] of [['fixture-source',['v1','v2']], ['draft-source',['v1']], ['race-source',['race-v1','race-v2']]] as const) {
      for (const version of versions) await store.withdraw(scope,sourceId,version,'synthetic-cleanup').catch(error => {
        if (error.code !== 'SOURCE_NOT_VISIBLE') throw error;
      });
    }
    await store.close();
  }
});

test('真实 DB 全集读取在 SQL 隔离所有 scope/model，超限拒绝而不截断，按 ID 重查阻止撤回泄漏', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async () => {
  const store = new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
  const scope = { tenantId: 'synthetic-bounded-' + randomUUID(), courseId: 'c', courseVersion: 'v1', audience: 'teacher' as const };
  const model = 'qwen3.7-text-embedding';
  const vector = Array<number>(1024).fill(0); vector[0] = 1;
  const documents: RagDocument[] = [
    { ...scope, sourceId:'visible', version:'v1', title:'合成测试', kind:'markdown', publication:'approved', blocks:[
      { heading:'',locator:'row:1',text:'蓝星班账号规则。' }, { heading:'',locator:'row:2',text:'蓝星班安全后缀：请勿立即操作。' },
    ] },
  ];
  // 正好两块即可通过较小合法 bound 走同一溢出路径，无需制造 2001 条数据。
  for (const change of [{tenantId:scope.tenantId+'-other'}, {courseId:'other'}, {courseVersion:'other'}, {audience:'student' as const}]) {
    documents.push({...documents[0], ...change, sourceId:'scope-decoy'});
  }
  documents.push({...documents[0],sourceId:'flash-only'});
  documents.push({...documents[0],sourceId:'draft-only'});
  try {
    await store.migrate();
    const children: string[] = [];
    for (const doc of documents) {
      const ingested = await store.ingest(doc);
      const indexedModel = doc.sourceId === 'flash-only' ? 'qwen3.7-text-embedding-flash' : model;
      await store.saveEmbeddings(ingested.documentKey,indexedModel,ingested.children.map(child=>({childId:child.childId,vector})));
      if (doc.sourceId === 'visible') children.push(...ingested.children.map(child=>child.childId));
      if (doc.sourceId !== 'draft-only') await store.publish({tenantId:doc.tenantId,courseId:doc.courseId,courseVersion:doc.courseVersion,audience:doc.audience},doc.sourceId,doc.version,indexedModel,{actorId:'synthetic-reviewer',confirmed:true});
    }
    assert.equal(children.length,2);
    const corpus = await store.listPublishedChildren(scope,model,2);
    assert.deepEqual(corpus.map(child=>child.childId).sort(),children.sort());
    assert(corpus.every(child=>child.sourceId === 'visible' && !('parentText' in child)));
    await assert.rejects(store.listPublishedChildren(scope,model,1),{code:'RAG_PUBLISHED_CHILD_LIMIT_EXCEEDED'});
    assert.equal(RAG_MAX_PUBLISHED_CHILDREN,2000);
    await assert.rejects(store.listPublishedChildren(scope,model,2001));
    assert.equal((await store.listPublishedChildren(scope,model)).length,2);
    const fresh = await store.getPublishedChildrenByIds(scope,model,children);
    assert.equal(fresh.length,2);
    assert(fresh.some(child=>child.parentText.endsWith('请勿立即操作。')));
    for (const change of [{tenantId:'other'}, {courseId:'other'}, {courseVersion:'other'}, {audience:'student' as const}]) {
      assert.deepEqual(await store.getPublishedChildrenByIds({...scope,...change},model,children),[]);
    }
    assert.deepEqual(await store.getPublishedChildrenByIds(scope,'qwen3.7-text-embedding-flash',children),[]);
    await store.withdraw(scope,'visible','v1','synthetic-reviewer');
    assert.deepEqual(await store.getPublishedChildrenByIds(scope,model,children),[]);
    assert.deepEqual(await store.listPublishedChildren(scope,model),[]);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(store.listPublishedChildren(scope,model,2,controller.signal),{code:'RAG_ABORTED'});
    await assert.rejects(store.getPublishedChildrenByIds(scope,model,children,controller.signal),{code:'RAG_ABORTED'});
    await assert.rejects(store.search(scope,model,vector,40,controller.signal),{code:'RAG_ABORTED'});
  } finally {
    try {
      for (const doc of documents) await store.withdraw({tenantId:doc.tenantId,courseId:doc.courseId,courseVersion:doc.courseVersion,audience:doc.audience},doc.sourceId,doc.version,'synthetic-cleanup').catch(error=>{
        if(error.code !== 'SOURCE_NOT_VISIBLE') throw error;
      });
    } finally { await store.close(); }
  }
});
