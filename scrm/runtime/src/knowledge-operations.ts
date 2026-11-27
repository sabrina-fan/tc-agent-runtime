import { createHash } from 'node:crypto';
import { RunFault } from './run-foundation.js';

/** Process-local single-flight, including failures. Restart is not a retry-cost guarantee. */
export class KnowledgeOperations {
 private calls=new Map<string,{digest:string;promise:Promise<unknown>}>();
 async execute(key:string,identity:unknown,work:()=>Promise<unknown>){
  const digest=createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const existing=this.calls.get(key);
  if(existing){if(existing.digest!==digest)throw new RunFault('IDEMPOTENCY_CONFLICT',409);return existing.promise;}
  if(this.calls.size>=1000)throw new RunFault('KNOWLEDGE_SESSION_LIMIT',429);
  const promise=Promise.resolve().then(work);this.calls.set(key,{digest,promise});return promise;
 }
}
