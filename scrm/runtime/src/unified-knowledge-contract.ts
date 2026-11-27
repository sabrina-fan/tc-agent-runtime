import {z} from 'zod';
const count=z.number().int().nonnegative();
export const unifiedKnowledgeStatusSchema=z.object({
 engine:z.literal('unified-four-source-v1'),ready:z.boolean(),
 snapshotId:z.string().regex(/^[a-f0-9]{64}$/).nullable(),
 status:z.enum(['active','staging','retired','not_ready']),
 documents:count,chunks:count,vectors:count,
 sources:z.array(z.object({key:z.enum(['business-qa','coach-cases','operation-guides','business-docs']),documents:count,chunks:count,vectors:count,ready:z.boolean()}).strict()).length(4),
}).strict().superRefine((s,ctx)=>{
 if(new Set(s.sources.map(x=>x.key)).size!==4)ctx.addIssue({code:'custom',path:['sources'],message:'四源统计必须各出现一次'});
});
export type UnifiedKnowledgeStatus=z.infer<typeof unifiedKnowledgeStatusSchema>;
