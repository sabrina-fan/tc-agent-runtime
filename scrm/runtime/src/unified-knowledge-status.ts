import {multiRagSourceKeys} from './multi-rag-contract.js';
import {unifiedKnowledgeStatusSchema} from './unified-knowledge-contract.js';
import type {UnifiedKnowledgeStatus} from './unified-knowledge-contract.js';
export {unifiedKnowledgeStatusSchema} from './unified-knowledge-contract.js';
export type {UnifiedKnowledgeStatus} from './unified-knowledge-contract.js';
import {isUnifiedReplyReady,loadLocalUnifiedReplyResources} from './unified-reply.js';
import type {LiveSnapshotStats} from './live-rag-contract.js';

export function publicUnifiedKnowledgeStatus(stats:LiveSnapshotStats|null):UnifiedKnowledgeStatus{
 return unifiedKnowledgeStatusSchema.parse({engine:'unified-four-source-v1',ready:isUnifiedReplyReady(stats),snapshotId:stats?.snapshotId??null,status:stats?.status??'not_ready',documents:stats?.documents??0,chunks:stats?.chunks??0,vectors:stats?.vectors??0,
  sources:multiRagSourceKeys.map(key=>{const s=stats?.perSource[key];return {key,documents:s?.documents??0,chunks:s?.chunks??0,vectors:s?.vectors??0,ready:!!(stats?.status==='active'&&s&&s.documents>0&&s.chunks>0&&s.chunks===s.vectors)};}),
 });
}
/** Read-only statistics, no document content, model calls, publication or vector rebuilding. */
export async function getLocalUnifiedKnowledgeStatus():Promise<UnifiedKnowledgeStatus>{
 const resources=await loadLocalUnifiedReplyResources();
 try{return publicUnifiedKnowledgeStatus(await resources.store.stats());}finally{await resources.store.close();}
}
