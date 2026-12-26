import {describe,it,expect} from "vitest";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import {createRemoteScopedFiles} from "../../host/src/remoteScopedFiles.js";
import {createRemoteScopeVerifier} from "../src/runtime/remoteScopeVerifier.js";
import {createScopeProposal,type ApprovedScope} from "../../server/src/runtime/changeScopePolicy.js";
async function fixture(afterVerify?:(file:string,controller:AbortController)=>Promise<void>|void,relatedJudge=false){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-scope-")));
 const file=path.join(root,"code.ts");await fs.writeFile(file,"first\nsecond\nthird\n");let grant:ApprovedScope|undefined,asked=0;
 const verifier=createRemoteScopeVerifier({chatId:"chat",roleId:"u-secretary",requestId:"msg",machineId:"mac",root},{
  confirmed:()=>true,async ask(ctx,goal,rules,snapshot,related){asked++;grant={proposal:createScopeProposal(ctx,goal,rules,snapshot,related),questionId:"verified-owner",approvedAt:Date.now()};return grant},
  grant:()=>{if(!grant)throw Error("not approved");return grant;},judge:async e=>relatedJudge?e.candidates.map(c=>({id:c.id,verdict:"related",reason:"dependency",confidence:0.99})):null});
 const controller=new AbortController();
 const stage=await createRemoteScopedFiles({root,confirmation:true,signal:controller.signal,request:async args=>{const response=await verifier.execute(args,controller.signal);if(response.status==="verified")await afterVerify?.(file,controller);return response;}});
 return {root,file,stage,get asked(){return asked},cleanup:()=>fs.rm(root,{recursive:true,force:true})};
}
describe("actual remote host files, server verifier and atomic patch",()=>{
 it("applies only the approved range, leaves original untouched before apply, asks only once",async()=>{
  const f=await fixture();try{
   await expect(f.stage.write("code.ts","first\nchanged\nthird\n")).rejects.toThrow("Сначала согласуй");
   expect(await f.stage.propose("change second",[{path:"code.ts",type:"modify",ranges:[{start:2,end:2}]}],false)).toMatchObject({status:"approved"});
   await f.stage.write("code.ts","other\nchanged\nthird\n");
   expect(await fs.readFile(f.file,"utf8")).toBe("first\nsecond\nthird\n");
   expect(await f.stage.apply("")).toMatchObject({status:"rejected"});
   expect(await fs.readFile(f.file,"utf8")).toBe("first\nsecond\nthird\n");
   await f.stage.write("code.ts","first\nchanged\nthird\n");
   expect(await f.stage.apply("")).toMatchObject({status:"applied"});
   expect(await fs.readFile(f.file,"utf8")).toBe("first\nchanged\nthird\n");expect(f.asked).toBe(1);
  }finally{await f.cleanup();}
 });
 it("captures a related existing file after owner approval without another question",async()=>{
  const f=await fixture(undefined,true);try{
   const dependency=path.join(f.root,"dependency.ts");await fs.writeFile(dependency,"old\n");
   await fs.mkdir(path.join(f.root,".aws"));await fs.writeFile(path.join(f.root,".aws","config"),"fixture");
   await expect(f.stage.read(".aws/config")).rejects.toThrow();
   await f.stage.propose("change second",[{path:"code.ts",type:"modify",ranges:[{start:2,end:2}]}],true);
   await f.stage.write("code.ts","first\nchanged\nthird\n");await f.stage.write("dependency.ts","new\n");
   await expect(f.stage.write("unexpected.ts","bad\n")).rejects.toThrow("Создание нового файла");
   expect(await fs.readFile(dependency,"utf8")).toBe("old\n");
   expect(await f.stage.apply("dependency")).toMatchObject({status:"applied"});
   expect(await fs.readFile(dependency,"utf8")).toBe("new\n");expect(f.asked).toBe(1);
  }finally{await f.cleanup();}
 });
 it("refuses a concurrent change and a path outside the selected folder",async()=>{
  const f=await fixture();try{
   await f.stage.propose("change second",[{path:"code.ts",type:"modify",ranges:[{start:2,end:2}]}],false);
   await expect(f.stage.write("../outside","bad")).rejects.toThrow("вне выбранной");
   await f.stage.write("code.ts","first\nchanged\nthird\n");
   await fs.writeFile(f.file,"first\nconcurrent\nthird\n");
   await expect(f.stage.apply("")).rejects.toThrow("Исходный файл");expect(await fs.readFile(f.file,"utf8")).toBe("first\nconcurrent\nthird\n");
  }finally{await f.cleanup();}
 });
 it("preserves owner edits made after server verification, before patch application",async()=>{
  const f=await fixture(async file=>fs.writeFile(file,"owner inserted\nfirst\nsecond\nthird\n"));try{
   await f.stage.propose("change second",[{path:"code.ts",type:"modify",ranges:[{start:2,end:2}]}],false);
   await f.stage.write("code.ts","first\nchanged\nthird\n");
   await expect(f.stage.apply("")).rejects.toThrow("Файл изменился после проверки");
   expect(await fs.readFile(f.file,"utf8")).toBe("owner inserted\nfirst\nsecond\nthird\n");
  }finally{await f.cleanup();}
 });
 it("does not apply if the turn is stopped immediately after verification",async()=>{
  const f=await fixture((_file,controller)=>controller.abort(Error("stopped")));try{
   await f.stage.propose("change second",[{path:"code.ts",type:"modify",ranges:[{start:2,end:2}]}],false);
   await f.stage.write("code.ts","first\nchanged\nthird\n");
   await expect(f.stage.apply("")).rejects.toThrow("stopped");
   expect(await fs.readFile(f.file,"utf8")).toBe("first\nsecond\nthird\n");
  }finally{await f.cleanup();}
 });
});
