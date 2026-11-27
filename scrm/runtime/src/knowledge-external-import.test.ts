import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepareExternalKnowledge} from './knowledge-external-import.js';
const fixture=()=>({schemaVersion:1,status:'draft_review_only_not_imported',records:[{id:'qa-course-000001-2',question:'合成问题',source:{file:'D:/课程QA.xlsx',sheetId:'000001',sheet:'抖音带货课1-21课程',row:2,questionCell:'A2'},answers:[{label:'A1',column:'B',cell:'B2',text:'旧答案',role:'answer_variant'},{label:'A2',column:'C',cell:'C2',text:'另一答案',role:'answer_variant'}],unknownFields:[],issues:['final_answer_not_selected'],status:'draft'}]});
test('external QA import retains all variants without choosing an answer',()=>{
 const [item]=prepareExternalKnowledge(fixture());assert.equal(item.answer,'');assert.equal(item.domain,'course-support');assert.equal(item.answerVariants?.length,2);assert.equal(item.answerVariants?.[1].text,'另一答案');assert.equal(item.answerSelectionRequired,true);assert.equal(item.source.questionCell,'A2');
});
test('external QA source identity mismatches and duplicate IDs fail before import',()=>{
 const data=fixture();data.records[0].source.row=3;assert.throws(()=>prepareExternalKnowledge(data));
 const duplicate=fixture();duplicate.records.push(duplicate.records[0]);assert.throws(()=>prepareExternalKnowledge(duplicate),/DUPLICATE_SOURCE_ID/);
});
test('sales records remain separate and private phone placeholders are masked',()=>{
 const data=fixture();data.records[0].id='qa-audit-000009-3';data.records[0].source={file:'D:/3-1QA审核版总表.xlsx',sheetId:'000009',sheet:'销转课-线上大课',row:3,questionCell:'B3'};data.records[0].answers=[{label:'客服回答',column:'C',cell:'C3',text:'电话13812345678',role:'original_answer'}];
 const [item]=prepareExternalKnowledge(data);assert.equal(item.domain,'sales-conversion');assert.equal(item.answer,'');assert.equal(item.answerVariants?.[0].text,'电话[手机号已隐藏]');
});
