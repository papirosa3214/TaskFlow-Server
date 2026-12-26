import {describe,expect,it,vi} from "vitest";
import {createScopeProposal,scopeQuestion,approveScope,ScopeVerifier,verifySelectiveWithoutGrant,type ScopeContext,type TreeSnapshot} from "../src/runtime/changeScopePolicy.js";

const ctx:ScopeContext={chatId:"chat",roleId:"u-secretary",requestId:"req",machineId:"server-110",root:"/projects/app",baseRevision:"base"};
const tree=(files:Record<string,string>):TreeSnapshot=>new Map(Object.entries(files).map(([path,text])=>[path,{text,mode:0o644}]));
const base=tree({"src/A.ts":"a\nb\nc\nd\ne\nf\n","src/B.ts":"first\nold\nlast\n","config/credentials.json":"{}\n"});
const rule={path:"src/A.ts",type:"modify" as const,ranges:[{start:2,end:3}]};
const make=(rules=[rule],related=true)=>{
 const proposal=createScopeProposal(ctx,"Изменить экран",rules,base,related,1000);
 const question=scopeQuestion(proposal);
 return approveScope(proposal,"q1",{id:"q1",chat_id:ctx.chatId,role_id:ctx.roleId,status:"answered",payload_json:JSON.stringify(question),answer_json:JSON.stringify({answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}),answered_at:"1970-01-01 00:00:02"},2000);
};
describe("одно согласование и проверка фактических изменений",()=>{
 it("принимает только точное согласование связанного пакета",()=>{
  const p=createScopeProposal(ctx,"Изменить экран",[rule],base,true,1000);
  const q=scopeQuestion(p);const row={id:"q1",chat_id:"chat",role_id:"u-secretary",status:"answered",payload_json:JSON.stringify(q),answer_json:JSON.stringify({answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}),answered_at:"1970-01-01 00:00:02"};
  expect(approveScope(p,"q1",row,2000).proposal.id).toBe(p.id);
  for(const bad of [{...row,id:"q2"},{...row,chat_id:"other"},{...row,status:"open"},{...row,payload_json:JSON.stringify({...q,note:"другой пакет"})},{...row,answer_json:JSON.stringify({answers:[{questionIndex:0,selected:["Разрешить пакет"],custom:"нет"}]})}])
   expect(()=>approveScope(p,"q1",bad,2000)).toThrow();
 });
 it("пропускает диапазон и не вызывает Qwen для согласованных правок",async()=>{
  const judge=vi.fn();const v=new ScopeVerifier(judge);
  const staged=tree({"src/A.ts":"a\nB\nC\nd\ne\nf\n","src/B.ts":"first\nold\nlast\n","config/credentials.json":"{}\n"});
  const result=await v.verify(make(),ctx,base,staged,base,"",3000);
  expect(result.allowed).toBe(true);expect(result.changes).toHaveLength(1);expect(judge).not.toHaveBeenCalled();
 });
 it("проверяет дополнительные изменения одним вызовом Qwen, отклоняет постороннее и кэширует точный diff",async()=>{
  const judge=vi.fn(async(e:any)=>e.candidates.map((c:any)=>({id:c.id,verdict:c.path==="src/B.ts"?"related":"unrelated",reason:"проверка зависимости",confidence:0.99})));
  const v=new ScopeVerifier(judge); const grant=make();
  const staged=tree({"src/A.ts":"a\nB\nc\nd\ne\nF\n","src/B.ts":"first\nnew\nlast\n","config/credentials.json":"{}\n"});
  const result=await v.verify(grant,ctx,base,staged,base,"Связанный тест B не проходит",3000);
  expect(result.allowed).toBe(false);expect(judge).toHaveBeenCalledTimes(1);
  expect(result.changes.filter(x=>x.decision==="related")).toHaveLength(1);
  expect(result.changes.filter(x=>x.decision==="unrelated")).toHaveLength(1);
  const fixed=tree({"src/A.ts":"a\nB\nc\nd\ne\nf\n","src/B.ts":"first\nnew\nlast\n","config/credentials.json":"{}\n"});
  expect((await v.verify(grant,ctx,base,fixed,base,"Связанный тест B не проходит",4000)).allowed).toBe(true);
  expect(judge).toHaveBeenCalledTimes(1);
 });
 it("не расширяет область по вердикту модели: другие машины, секреты, создание и удаление",async()=>{
  const judge=vi.fn(async(e:any)=>e.candidates.map((c:any)=>({id:c.id,verdict:"related",reason:"ok",confidence:1}))); const v=new ScopeVerifier(judge);const grant=make();
  const changed=tree({"src/A.ts":"a\nb\nc\nd\ne\nf\n","new.ts":"new\n","config/credentials.json":"{ x }\n"});
  const result=await v.verify(grant,ctx,base,changed,base,"ok",3000);
  expect(result.allowed).toBe(false);expect(result.changes.every(x=>x.decision==="owner")).toBe(true);expect(judge).not.toHaveBeenCalled();
  await expect(v.verify(grant,{...ctx,machineId:"mac"},base,changed,base,"",3000)).rejects.toThrow();
 });
 it("отказывает при изменении исходника другим исполнителем и при отсутствии ответа Qwen",async()=>{
  const staged=tree({"src/A.ts":"a\nb\nc\nd\ne\nf\n","src/B.ts":"first\nnew\nlast\n","config/credentials.json":"{}\n"});
  const live=tree({"src/A.ts":"a\nb\nc\nd\ne\nf\n","src/B.ts":"first\nexternal\nlast\n","config/credentials.json":"{}\n"});
  const v=new ScopeVerifier(async()=>null);
  expect((await v.verify(make(),ctx,base,staged,base,"test failed",3000)).allowed).toBe(false);
  await expect(v.verify(make(),ctx,base,staged,live,"test failed",3000)).rejects.toThrow("изменил");
 });
 it("explicit supplemental owner decision binds the exact candidate, not the next edit",async()=>{
  const verifier=new ScopeVerifier(async()=>null),grant=make([rule],true);
  const changed=tree({"src/A.ts":"a\nB\nc\nd\ne\nf\n","src/B.ts":"first\nnew\nlast\n","config/credentials.json":"{}\n"});
  const before=await verifier.verify(grant,ctx,base,changed,base,"need dependency",3000);
  expect(before.allowed).toBe(false);const extra=before.changes.filter(x=>x.decision==="owner");
  verifier.recordOwnerExtension(grant,extra);
  expect((await verifier.verify(grant,ctx,base,changed,base,"need dependency",3000)).allowed).toBe(true);
  const different=tree({"src/A.ts":"a\nB\nc\nd\ne\nf\n","src/B.ts":"first\nother\nlast\n","config/credentials.json":"{}\n"});
  expect((await verifier.verify(grant,ctx,base,different,base,"need dependency",3000)).allowed).toBe(false);
 });
 it("deletion of ordinary document still requires owner consent",async()=>{
  const b=tree({"report.md":"owner document\n"});
  const result=await verifySelectiveWithoutGrant(b,tree({}),b,new Set(["report.md"]));
  expect(result.allowed).toBe(false);expect(result.changes[0].decision).toBe("owner");
 });
 it("не принимает обход пути и вставку вне согласованного участка",async()=>{
  expect(()=>createScopeProposal(ctx,"x",[{path:"../outside",type:"modify",ranges:[{start:1,end:1}]}],base,true,1000)).toThrow();
  const staged=tree({"src/A.ts":"insert\na\nb\nc\nd\ne\nf\n","src/B.ts":"first\nold\nlast\n","config/credentials.json":"{}\n"});
  expect((await new ScopeVerifier(async()=>null).verify(make([rule],false),ctx,base,staged,base,"",3000)).allowed).toBe(false);
 });
});

describe("локальный арбитр дополнительных изменений",()=>{
 it("использует только локальную Qwen, возвращает решения по всем ID",async()=>{
  const {judgeChangeScope}=await import("../src/runtime/changeScopeArbiter.js");
  const staged=tree({"src/A.ts":"a\nb\nc\nd\ne\nF\n","src/B.ts":"first\nold\nlast\n","config/credentials.json":"{}\n"});
  const request=vi.fn<typeof fetch>(async(url,init)=>{
   expect(url).toBe("http://127.0.0.1:11434/api/chat");
   const body=JSON.parse(String(init?.body));
   expect(body.model).toBe("qwen3.5:9b");expect(init?.redirect).toBe("error");
   const e=JSON.parse(body.messages[1].content);
   return new Response(JSON.stringify({done:true,done_reason:"stop",message:{content:JSON.stringify({decisions:e.candidates.map((c:any)=>({id:c.id,verdict:"related",reason:"Связанный тест",confidence:0.98}))})}}));
  });
  const result=await new ScopeVerifier(e=>judgeChangeScope(e,request)).verify(make(),ctx,base,staged,base,"Связанный тест упал",3000);
  expect(result.allowed).toBe(true);expect(request).toHaveBeenCalledTimes(1);
 });
 it("не доверяет подложному ID, при недоступности Qwen или некорректном ответе закрывает расширение",async()=>{
  const {judgeChangeScope}=await import("../src/runtime/changeScopeArbiter.js");
  const staged=tree({"src/A.ts":"a\nb\nc\nd\ne\nF\n","src/B.ts":"first\nold\nlast\n","config/credentials.json":"{}\n"});
  const request=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({done:true,message:{content:JSON.stringify({decisions:[{id:"fake",verdict:"related",reason:"ok",confidence:1}]})}})));
  const result=await new ScopeVerifier(e=>judgeChangeScope(e,request)).verify(make(),ctx,base,staged,base,"Связанный тест упал",3000);
  expect(result.allowed).toBe(false);expect(result.changes[0].decision).toBe("owner");
 });
});
