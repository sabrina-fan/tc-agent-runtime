import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ragLinkSchema } from './rag-document.js';

const defaultFile=resolve(fileURLToPath(new URL('../../../',import.meta.url)),'.workbuddy/output/material-review-20261111/normalized-materials.json');
const sourceSchema=z.object({file:z.string().max(300),sheet:z.string().max(100),row:z.number().optional(),titleCell:z.string().optional(),targetCell:z.string().optional(),questionCell:z.string().optional(),teacherAnswerCell:z.string().optional()});
const guide=z.object({id:z.string(),source:sourceSchema,title:z.string(),originalValue:z.string(),urls:z.array(z.string()),issues:z.array(z.string()).default([])});
const qa=z.object({id:z.string(),source:sourceSchema,question:z.string(),teacherAnswer:z.string(),internalNotes:z.string(),material:z.string(),untitledSupplement:z.string().optional(),lessonLabel:z.string(),issues:z.array(z.string()).default([])});
const documentSchema=z.object({guides:z.array(guide).max(5000),teacherQa:z.array(qa).max(5000)});
const mask=(s:string)=>s.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g,'[手机号已隐藏]').replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|Bearer\s+\S+)/g,'[凭证已隐藏]');
export function listReviewMaterials(query:unknown,file=defaultFile){
 const {kind,q,page,pageSize}=z.object({kind:z.enum(['guide','qa']).default('guide'),q:z.string().max(100).default(''),page:z.coerce.number().int().min(1).max(1000).default(1),pageSize:z.coerce.number().int().refine(value=>[10,20,50].includes(value),'pageSize must be 10, 20 or 50').default(10)}).strict().parse(query);
 const data=documentSchema.parse(JSON.parse(readFileSync(file,'utf8')));
 const all=kind==='guide'?data.guides.map(g=>({id:g.id,kind:'guide' as const,title:mask(g.title),source:g.source,lessonLabel:'',text:mask(g.originalValue),answer:'',internalNotes:'',material:'',supplement:'',urls:g.urls.filter(url=>ragLinkSchema.safeParse({label:g.title,url,shareApproved:true,verification:'unverified'}).success),issues:g.issues,publication:'未发布',verification:'链接访问未核验'})):
 data.teacherQa.map(a=>({id:a.id,kind:'qa' as const,title:mask(a.question),source:a.source,lessonLabel:a.lessonLabel,text:mask(a.question),answer:mask(a.teacherAnswer),internalNotes:mask(a.internalNotes),material:mask(a.material),supplement:mask(a.untitledSupplement??''),urls:[] as string[],issues:a.issues,publication:'未发布',verification:'老师原答待业务审核'}));
 const filtered=all.filter(r=>[r.title,r.text,r.answer,r.lessonLabel,r.material].some(v=>v.toLowerCase().includes(q.toLowerCase())));
 return {mode:'review-only' as const,total:filtered.length,page,pageSize,items:filtered.slice((page-1)*pageSize,page*pageSize),counts:{guides:data.guides.length,teacherQa:data.teacherQa.length},warning:'本地只读审核资料，不是已发布知识；模型测试回复不在此列表。'};
}
