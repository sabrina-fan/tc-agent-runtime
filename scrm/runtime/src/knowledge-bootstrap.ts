import { listReviewMaterials } from './rag-material-review.js';
import type { KnowledgeManagement } from './knowledge-management.js';

/** Import current prepared sources as drafts, never review, embed or publish. */
export async function bootstrapPreparedKnowledge(manager:KnowledgeManagement){
 const items:unknown[]=[];
 for(const kind of ['guide','qa'] as const){
  for(let page=1;;page++){
   const batch=listReviewMaterials({kind,page,pageSize:50});items.push(...batch.items);
   if(page*50>=batch.total)break;
  }
 }
 return manager.bootstrap(items,'local-prepared-import');
}
