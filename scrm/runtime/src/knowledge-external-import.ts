import { z } from 'zod';
import { knowledgePayloadSchema } from './knowledge-contract.js';
import type { KnowledgePayload } from './knowledge-contract.js';
import type { KnowledgeManagement } from './knowledge-management.js';

const column=z.string().regex(/^[A-Z]{1,3}$/);
const cell=z.string().regex(/^[A-Z]{1,3}[1-9][0-9]*$/);
const answer=z.object({label:z.string().max(200),column,cell,text:z.string().max(30000),role:z.enum(['original_answer','review_suggestion','answer_variant'])}).strict();
const unknownField=z.object({column,cell,text:z.string().max(30000),role:z.literal('unlabeled_source_field')}).strict();
const source=z.object({file:z.enum(['D:/3-1QA审核版总表.xlsx','D:/课程QA.xlsx']),sheetId:z.string().regex(/^00000[1-9ab]$/),sheet:z.string().min(1).max(100),row:z.number().int().positive(),questionCell:cell}).strict();
const record=z.object({id:z.string().regex(/^qa-(?:audit|course)-00000[1-9ab]-[1-9][0-9]*$/),question:z.string().min(1).max(4000),answers:z.array(answer).min(1).max(10),unknownFields:z.array(unknownField).max(10),source,issues:z.array(z.string().min(1).max(200)).max(100),status:z.literal('draft')}).strict().superRefine((r,ctx)=>{
 const expected=`qa-${r.source.file.includes('审核')?'audit':'course'}-${r.source.sheetId}-${r.source.row}`;
 if(r.id!==expected||!r.source.questionCell.endsWith(String(r.source.row)))ctx.addIssue({code:'custom',message:'source identity mismatch'});
 for(const a of [...r.answers,...r.unknownFields])if(a.cell!==`${a.column}${r.source.row}`)ctx.addIssue({code:'custom',message:'source cell mismatch'});
});
const salesSheets=new Set(['销转课-线上大课','销转课-电商品','带货云课堂（销转课）']);
const mask=(value:string)=>value.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g,'[手机号已隐藏]').replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|Bearer\s+\S+)/g,'[凭证已隐藏]');

/** A source record is not a selected answer: never pick A1 or a review suggestion automatically. */
export function prepareExternalKnowledge(raw:unknown):KnowledgePayload[]{
 const parsed=z.object({schemaVersion:z.literal(1),status:z.literal('draft_review_only_not_imported'),records:z.array(record).max(5000)}).parse(raw);
 if(new Set(parsed.records.map(r=>r.id)).size!==parsed.records.length)throw new Error('DUPLICATE_SOURCE_ID');
 return parsed.records.map(r=>knowledgePayloadSchema.parse({
  id:r.id,kind:'qa',title:mask(r.question),text:mask(r.question),answer:'',lessonLabel:r.source.sheet,
  internalNotes:'',material:'',supplement:'',urls:[],issues:[...new Set([...r.issues,'final_answer_not_selected'])],
  source:r.source,publication:'草稿',verification:'全部原始答案与修改意见待人工选定，不按版本号或文件名自动采用',
  answerVariants:r.answers.map(a=>({...a,text:mask(a.text)})),unknownFields:r.unknownFields.map(a=>({...a,text:mask(a.text)})),
  answerSelectionRequired:true,domain:salesSheets.has(r.source.sheet)?'sales-conversion':'course-support',
 }));
}

export async function importExternalKnowledge(manager:KnowledgeManagement,raw:unknown){
 const items=prepareExternalKnowledge(raw);let inserted=0,skipped=0;
 // Validate every payload before the first write; short transactions preserve resumability.
 for(let i=0;i<items.length;i+=100){const result=await manager.bootstrap(items.slice(i,i+100),'local-external-qa-import');inserted+=result.inserted;skipped+=result.skipped;}
 return {inserted,skipped,total:items.length};
}
