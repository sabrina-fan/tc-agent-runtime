import type { MultiRagErrorReason } from './multi-rag-contract.js';

export class TeacherStreamError extends Error {
 constructor(readonly reason: MultiRagErrorReason) { super(reason); }
}
function invalid():never { throw new TeacherStreamError('invalid_json'); }
type Path = (string | number)[];
type Frame = { kind:'object'|'array'; path:Path; state:string; key?:string; index:number; keys:Set<string> };

// 逐字符识别 JSON 路径；只把明确的正文字符串送入回调，未知字段绝不参与提取。
export class TeacherTextParser {
 private stack:Frame[]=[];
 private root=false;
 private string?:{key:boolean; path:Path; raw:string; escape:boolean; unicode:string|null; index?:number; pending:string};
 private primitive='';
 private primitiveActive=false;
 constructor(private turn:boolean, private callback:(index:number,text:string)=>Promise<void>) {}
 private path():Path {
  const parent=this.stack.at(-1);
  return parent ? [...parent.path,parent.kind==='array'?parent.index:parent.key!] : [];
 }
 private target(path:Path):number|undefined {
  if(this.turn)return path.length===4&&path[0]==='reply'&&path[1]==='messages'&&typeof path[2]==='number'&&path[3]==='text'?path[2]:undefined;
  if(path.length===2&&path[0]==='replyMessages'&&typeof path[1]==='number')return path[1];
  return undefined;
 }
 private begin() {
  const parent=this.stack.at(-1);
  if(!parent){if(this.root)invalid();this.root=true;return;}
  if(parent.state!=='value'&&parent.state!=='valueOrEnd')invalid();
  parent.state='commaOrEnd';
 }
 async feed(content:string) {
  const events:{index:number;text:string}[]=[];
  const emit=(index:number,text:string)=>{
   const last=events.at(-1);
   if(text&&last?.index===index&&last.text)last.text+=text;else events.push({index,text});
  };
  const decoded=(text:string)=>{
   const s=this.string!;
   if(s.index===undefined)return;
   for(const ch of text){
    if(s.pending){
     if(ch.charCodeAt(0)>=0xdc00&&ch.charCodeAt(0)<=0xdfff){emit(s.index,s.pending+ch);s.pending='';continue;}
     invalid();
    }
    const code=ch.charCodeAt(0);
    if(code>=0xd800&&code<=0xdbff&&ch.length===1)s.pending=ch;
    else if(code>=0xdc00&&code<=0xdfff)invalid();
    else emit(s.index,ch);
   }
  };
  for(let i=0;i<content.length;i++){
   const ch=content[i];
   if(this.string){
    const s=this.string;
    if(s.unicode!==null){
     if(!/[0-9a-f]/iu.test(ch))invalid();
     s.raw+=ch;s.unicode+=ch;
     if(s.unicode.length===4){decoded(String.fromCharCode(parseInt(s.unicode,16)));s.unicode=null;}
     continue;
    }
    if(s.escape){
     s.raw+=ch;s.escape=false;
     if(ch==='u'){s.unicode='';continue;}
     const escapes:Record<string,string>={'"':'"','\\':'\\','/':'/','b':'\b','f':'\f','n':'\n','r':'\r','t':'\t'};
     if(!(ch in escapes))invalid();decoded(escapes[ch]);continue;
    }
    if(ch==='\\'){s.raw+=ch;s.escape=true;continue;}
    if(ch==='"'){
     if(s.pending)invalid();
     if(s.key){
      const parent=this.stack.at(-1)!;
      const key=JSON.parse('"'+s.raw+'"') as string;
      if(parent.keys.has(key))invalid();
      parent.keys.add(key);parent.key=key;parent.state='colon';
     }else if(s.index!==undefined)emit(s.index,'');
     this.string=undefined;continue;
    }
    if(ch.charCodeAt(0)<32)invalid();s.raw+=ch;decoded(ch);continue;
   }
   if(this.primitiveActive){
    if(!/[\s,\]}]/u.test(ch)){this.primitive+=ch;continue;}
    try{const value:unknown=JSON.parse(this.primitive);if(value!==null&&typeof value!=='boolean'&&typeof value!=='number')invalid();}catch{invalid();}
    this.primitive='';this.primitiveActive=false;i--;continue;
   }
   if(/\s/u.test(ch))continue;
   const parent=this.stack.at(-1);
   if(ch==='"'){
    const key=parent?.kind==='object'&&(parent.state==='key'||parent.state==='keyOrEnd');
    const path=this.path();if(!key)this.begin();
    this.string={key:!!key,path,raw:'',escape:false,unicode:null,index:key?undefined:this.target(path),pending:''};continue;
   }
   if(ch==='{'||ch==='['){if(this.stack.length>=64)invalid();const path=this.path();this.begin();this.stack.push({kind:ch==='{'?'object':'array',path,state:ch==='{'?'keyOrEnd':'valueOrEnd',index:0,keys:new Set()});continue;}
   if(ch==='}'||ch===']'){
    if(!parent||parent.kind!==(ch==='}'?'object':'array')||!['commaOrEnd',parent.kind==='object'?'keyOrEnd':'valueOrEnd'].includes(parent.state))invalid();
    this.stack.pop();continue;
   }
   if(ch===':'){if(parent?.kind!=='object'||parent.state!=='colon')invalid();parent!.state='value';continue;}
   if(ch===','){if(!parent||parent.state!=='commaOrEnd')invalid();parent.state=parent.kind==='object'?'key':'value';parent.index++;continue;}
   this.begin();this.primitive=ch;this.primitiveActive=true;
  }
  for(const event of events)await this.callback(event.index,event.text);
 }
 finish() {if(this.string||this.stack.length||!this.root||this.primitiveActive)invalid();}
}

type Usage={prompt_tokens?:number;completion_tokens?:number;total_tokens?:number};
export async function readTeacherStream(response:Response,signal:AbortSignal,turn:boolean,callback:(index:number,text:string)=>Promise<void>,report:(usage:Usage|undefined,model:string|undefined)=>void) {
 if(!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')){
  await response.body?.cancel().catch(()=>{});throw new TeacherStreamError('invalid_schema');
 }
 if(!response.body)throw new TeacherStreamError('invalid_schema');
 const reader=response.body.getReader();
 const decoder=new TextDecoder('utf-8',{fatal:true});
 const parser=new TeacherTextParser(turn,async(index,text)=>{signal.throwIfAborted();await callback(index,text);signal.throwIfAborted();});
 let buffer='',data:string[]=[],frameBytes=0,wireBytes=0,raw='',rawBytes=0,stopped=false,done=false,usage:Usage|undefined,model:string|undefined;
 const dispatch=async()=>{
  const payload=data.join('\n');data=[];frameBytes=0;
  if(!payload)return;
  if(done)throw new TeacherStreamError('invalid_schema');
  if(payload==='[DONE]'){if(!stopped)throw new TeacherStreamError('truncated');done=true;return;}
  let event:any;try{event=JSON.parse(payload);}catch{invalid();}
  if(!event||typeof event!=='object'||event.error)throw new TeacherStreamError('invalid_schema');
  if(event.usage){
   const parsed:Usage={};
   for(const key of ['prompt_tokens','completion_tokens','total_tokens'] as const){const value=event.usage[key];if(value!==undefined){if(!Number.isSafeInteger(value)||value<0)throw new TeacherStreamError('invalid_schema');parsed[key]=value;}}
   usage=parsed;
  }
  if(typeof event.model==='string'&&event.model.length<=256)model=event.model;
  report(usage,model);
  if(!Array.isArray(event.choices)||event.choices.length>1)throw new TeacherStreamError('invalid_schema');
  for(const choice of event.choices){
   if(choice.index!==undefined&&choice.index!==0)throw new TeacherStreamError('invalid_schema');
   const delta=choice.delta;
   if(!delta||typeof delta!=='object'||Array.isArray(delta))throw new TeacherStreamError('invalid_schema');
   if(delta.tool_calls?.length||delta.function_call||choice.finish_reason==='tool_calls'||choice.finish_reason==='function_call')throw new TeacherStreamError('tool_call');
   if(choice.finish_reason==='length')throw new TeacherStreamError('truncated');
   if(stopped)throw new TeacherStreamError('invalid_schema');
   if(delta.content!==undefined&&delta.content!==null){
    if(typeof delta.content!=='string')throw new TeacherStreamError('invalid_schema');
    rawBytes+=Buffer.byteLength(delta.content);if(rawBytes>65536)throw new TeacherStreamError('response_too_large');
    raw+=delta.content;await parser.feed(delta.content);
   }
   if(choice.finish_reason!==undefined&&choice.finish_reason!==null){if(choice.finish_reason!=='stop')throw new TeacherStreamError('invalid_schema');stopped=true;}
  }
 };
 try{
  while(true){
   signal.throwIfAborted();
   let next:ReadableStreamReadResult<Uint8Array>;
   try{next=await reader.read();}catch{signal.throwIfAborted();throw new TeacherStreamError('network');}
   if(next.done){buffer+=decoder.decode();break;}
   wireBytes+=next.value.byteLength;if(wireBytes>1048576)throw new TeacherStreamError('response_too_large');
   buffer+=decoder.decode(next.value,{stream:true});
   let newline:number;
   while((newline=buffer.indexOf('\n'))>=0){
    const line=buffer.slice(0,newline).replace(/\r$/u,'');buffer=buffer.slice(newline+1);
    frameBytes+=Buffer.byteLength(line)+1;if(frameBytes>65536)throw new TeacherStreamError('response_too_large');
    if(!line)await dispatch();else if(line.startsWith('data:'))data.push(line.slice(5).replace(/^ /u,''));
   }
   if(frameBytes+Buffer.byteLength(buffer)>65536)throw new TeacherStreamError('response_too_large');
  }
  signal.throwIfAborted();
  if(buffer.trim()||data.length||!done||!stopped)throw new TeacherStreamError('truncated');
  parser.finish();return {content:raw,usage};
 }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
