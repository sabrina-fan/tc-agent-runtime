import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {listReviewMaterials} from './rag-material-review.js';

test('review pagination accepts only bounded page sizes and retains all matching rows across pages',()=>{
 const dir=mkdtempSync(join(tmpdir(),'rag-review-pagination-'));const path=join(dir,'fixture.json');
 writeFileSync(path,JSON.stringify({guides:Array.from({length:46},(_,i)=>({id:'g'+i,source:{file:'guide.xlsx',sheet:'sheet',titleCell:'B'+(i+2),targetCell:'C'+(i+2)},title:'合成指南'+i,originalValue:'video.mp4',urls:[],issues:[]})),teacherQa:[]}));
 assert.equal(listReviewMaterials({},path).items.length,10);
 for(const pageSize of [10,20,50]){
  const ids:string[]=[];
  for(let page=1;page<=Math.ceil(46/pageSize);page++){
   const result=listReviewMaterials({page:String(page),pageSize:String(pageSize)},path);
   assert.equal(result.pageSize,pageSize);assert.equal(result.total,46);ids.push(...result.items.map(i=>i.id));
  }
  assert.equal(ids.length,46);assert.equal(new Set(ids).size,46);
 }
 assert.equal(listReviewMaterials({page:'3',pageSize:'20'},path).items.length,6);
 assert.equal(listReviewMaterials({page:'2',pageSize:'50'},path).items.length,0);
 for(const pageSize of ['0','1','100','10.5','',null])assert.throws(()=>listReviewMaterials({pageSize},path));
 assert.equal(listReviewMaterials({q:'no-match',pageSize:'20'},path).total,0);
});

test('review material browser filters and projects source fields without publishing or model test output',()=>{
 const dir=mkdtempSync(join(tmpdir(),'rag-review-'));const path=join(dir,'fixture.json');
 writeFileSync(path,JSON.stringify({guides:[{id:'g1',source:{file:'guide.xlsx',sheet:'sheet',titleCell:'B2',targetCell:'C2',privatePath:'secret'},title:'测试指南',originalValue:'video.mp4',urls:['https://drive.weixin.qq.com/s?k=SyntheticOnly','javascript:alert(1)'],issues:[]}],teacherQa:[{id:'q1',source:{file:'qa.xlsx',sheet:'第0周',row:3,questionCell:'D3',teacherAnswerCell:'F3'},question:'测试问题',teacherAnswer:'请联系13812345678',internalNotes:'仅内部',material:'',lessonLabel:'W0',studentName:'不能返回'}],existingModelTests:[{answer:'不能作为原答'}]}));
 const guides=listReviewMaterials({},path);assert.equal(guides.total,1);assert.equal(guides.items[0].urls.length,1);assert.equal(guides.items[0].publication,'未发布');assert.equal(listReviewMaterials({q:'video'},path).total,1);assert(!JSON.stringify(guides).includes('privatePath'));
 const qa=listReviewMaterials({kind:'qa',q:'测试'},path);assert.equal(qa.total,1);assert(qa.items[0].answer.includes('[手机号已隐藏]'));assert(!JSON.stringify(qa).includes('13812345678'));assert(!JSON.stringify(qa).includes('studentName'));assert(!JSON.stringify(qa).includes('不能作为原答'));
 assert.equal(listReviewMaterials({kind:'qa',q:'不匹配'},path).total,0);assert.equal(listReviewMaterials({page:'2'},path).items.length,0);assert.throws(()=>listReviewMaterials({file:'/another'},path));assert.throws(()=>listReviewMaterials({page:'0'},path));
});
