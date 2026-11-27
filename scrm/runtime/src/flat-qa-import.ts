import { createHash } from 'node:crypto';
import { flatQaSeedsSchema } from './flat-qa-contract.js';
import type { FlatQaSeed } from './flat-qa-contract.js';
import { z } from 'zod';

const source=z.object({file:z.string(),sheet:z.string(),row:z.number().int().positive().optional(),questionCell:z.string().optional()}).passthrough();
const oldRecord=z.object({id:z.string(),question:z.string(),answers:z.array(z.object({text:z.string(),role:z.string()})),source,issues:z.array(z.string())});
const old77=z.object({id:z.string(),question:z.string(),teacherAnswer:z.string(),source,issues:z.array(z.string())});
const fresh=z.object({question:z.string(),answers:z.array(z.object({text:z.string(),label:z.string(),cell:z.string()})),annotations:z.array(z.object({text:z.string(),label:z.string(),cell:z.string()})),issues:z.array(z.string()),source});
const mask=(s:string)=>s.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g,'[手机号已隐藏]').replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|Bearer\s+\S+)/g,'[凭证已隐藏]');
const key=(s:string)=>createHash('sha256').update(s).digest('hex');

/** Old snapshots remain immutable; exact-Q replacements prefer the new four-file batch, not a specific file. */
export function buildFlatQaBatch(newInput:unknown,oldInput:unknown,preparedInput:unknown){
 const news=z.object({records:z.array(fresh)}).parse(newInput).records;
 const olds=z.object({records:z.array(oldRecord)}).parse(oldInput).records;
 const previous77=z.object({teacherQa:z.array(old77)}).parse(preparedInput).teacherQa;
 const seeds=new Map<string,FlatQaSeed>();
 const ensure=(q:string)=>{const question=mask(q.trim());let s=seeds.get(question);if(!s){s={question,answers:[],issues:[],provenance:{oldRefs:[],sourceRefs:[],annotations:[]}};seeds.set(question,s);}return s;};
 const add=(s:FlatQaSeed,a:string)=>{const text=mask(a);if(text.trim()&&!s.answers.includes(text))s.answers.push(text);};
 const replacements=new Set(news.filter(x=>x.answers.some(a=>a.text.trim())).map(x=>mask(x.question.trim())));
 for(const r of olds){
  const s=ensure(r.question);s.provenance.oldRefs.push({id:r.id,revision:1});
  s.provenance.sourceRefs.push({sourceId:r.id,file:r.source.file,sheet:r.source.sheet,row:r.source.row,cell:r.source.questionCell,label:'old-source-snapshot'});
  if(!replacements.has(s.question)){
   for(const a of r.answers){if(a.role==='review_suggestion'){if(a.text.trim()&&a.text.trim()!=='无')s.provenance.annotations.push({text:mask(a.text),sourceId:r.id,label:'历史修改建议'});}else add(s,a.text);}
   if(s.provenance.annotations.length)s.issues=[...new Set([...(s.issues??[]),'review_notes_or_step_requires_resolution'])];
  }
 }
 for(const r of previous77){const s=ensure(r.question);s.provenance.oldRefs.push({id:r.id,revision:1});s.provenance.sourceRefs.push({sourceId:r.id,file:r.source.file,sheet:r.source.sheet,row:r.source.row,cell:r.source.questionCell,label:'old-question-collection'});if(!replacements.has(s.question))add(s,r.teacherAnswer);}
 for(const q of replacements){const s=seeds.get(q);if(s){s.answers=[];s.provenance.annotations=[];s.issues=[];}}
 for(const r of news){
  const s=ensure(r.question);const sourceId='new-'+key(JSON.stringify(r.source));
  for(const a of r.answers){add(s,a.text);if(a.text.trim())s.provenance.sourceRefs.push({sourceId,file:r.source.file,sheet:r.source.sheet,row:r.source.row,cell:a.cell,label:a.label,rawText:mask(a.text)});}
  for(const a of r.annotations)s.provenance.annotations.push({text:mask(a.text),sourceId,label:a.label});
  s.issues=[...new Set([...(s.issues??[]),...r.issues])];
 }
 for(const s of seeds.values())if(!s.answers.length)s.issues=[...new Set([...(s.issues??[]),'missing_answer'])];
 const records=flatQaSeedsSchema.parse([...seeds.values()].sort((a,b)=>a.question.localeCompare(b.question)));
 return {records,sourceHash:key(JSON.stringify(records)),summary:{questions:records.length,answers:records.reduce((n,x)=>n+x.answers.length,0),flagged:records.filter(x=>x.issues.length).length,missingAnswers:records.filter(x=>!x.answers.length).length}};
}
