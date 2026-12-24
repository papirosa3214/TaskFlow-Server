import {expect, it, vi} from "vitest";
import {execFileSync} from "node:child_process";
import {existsSync} from "node:fs";
import {chatBulkTools, chatScriptBash} from "../src/runtime/chatBulkTools.js";

const read = {name:"read",description:"read",parameters:{},async execute(_id:string,args:any) {
  if (args.path === "denied") throw Error("Нет доступа");
  return {content:[{type:"text",text:args.path+" строка "+args.offset}]};
}};

it.each(["secretary","researcher","designer","architect"])("%s читает несколько файлов за один запрос", async role=>{
  const execute=vi.fn(read.execute);
  const tools=chatBulkTools(role,[{...read,execute}]);
  const batch=tools.find(t=>t.name==="read_many")!;
  const result=await batch.execute("id",{files:[{path:"a",offset:3},{path:"b"}]});
  expect(result.content.map((c:any)=>c.text).join(" ")).toMatch(/a строка 3.*b строка 1/s);
  expect(execute).toHaveBeenCalledTimes(2);
  await expect(batch.execute("id",{files:[{path:"denied"},{path:"b"}]})).rejects.toThrow("Нет доступа");
  expect(execute).toHaveBeenCalledTimes(3);
  await expect(batch.execute("id",{files:Array(31).fill({path:"a"})})).rejects.toThrow();
  expect(execute).toHaveBeenCalledTimes(3);
});

it("не расширяет набор других ролей или ролей без чтения",()=>{
  expect(chatBulkTools("builder",[read])).toEqual([read]);
  expect(chatBulkTools("designer",[])).toEqual([]);
});

it.each(["secretary","researcher","designer","architect"])("%s запускает составную команду файлом и сохраняет код отказа", async role=>{
  let file="";
  const bash=chatScriptBash(role,{name:"bash",description:"",parameters:{},async execute(_id:string,args:any){
    file=args.command.match(/^bash '([^']+)'$/)?.[1] ?? "";
    expect(existsSync(file)).toBe(true);
    return execFileSync("bash",[file],{encoding:"utf8",stdio:"pipe"});
  }});
  expect(await bash.execute("x",{command:"printf one && printf two"})).toBe("onetwo");
  expect(existsSync(file)).toBe(false);
  await expect(bash.execute("x",{command:"true; exit 7"})).rejects.toMatchObject({status:7});
  expect(existsSync(file)).toBe(false);
});

it("проверяет исходную команду и не меняет точечный запрос",async()=>{
  const execute=vi.fn(async(_id:string,_args:any)=>({}));
  const bash=chatScriptBash("architect",{name:"bash",description:"",parameters:{},execute});
  await expect(bash.execute("x",{command:"echo hi; pkill -f whatever"})).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
  await bash.execute("x",{command:"cat a"});
  expect(execute.mock.calls[0]).toEqual(["x",{command:"cat a"}]);
});

it("подсказывает пакет после двух чтений без повторного запуска",async()=>{
  const execute=vi.fn(read.execute);
  const [single]=chatBulkTools("researcher",[{...read,execute}]);
  const first=await single.execute("1",{path:"a"});
  const second=await single.execute("2",{path:"b"});
  expect(JSON.stringify(first)).not.toContain("read_many");
  expect(JSON.stringify(second)).toContain("read_many");
  expect(execute).toHaveBeenCalledTimes(2);
});

it("передаёт в сводку только имена прочитанных навыков, в том числе при отказе",async()=>{
  const batch=chatBulkTools("architect",[{...read,async execute(id,args){
    if (args.path.includes("closed")) throw Error("Нет доступа");
    return read.execute(id,args);
  }}])[1];
  const files=["one","closed"].map(name=>({path:"/private/skills/"+name+"/SKILL.md"}));
  const updates:any[]=[];
  await expect(batch.execute("id",{files},undefined,(value:any)=>updates.push(value))).rejects.toThrow("Нет доступа");
  expect(updates.at(-1)?.details.operation_calls).toMatchObject([
    {tool:"skill_read",skillName:"one",isError:false},
    {tool:"skill_read",skillName:"closed",isError:true},
  ]);
  expect(JSON.stringify(updates)).not.toContain("/private");
});

it("исполняет конвейер из файла, пропускает символ в кавычках",async()=>{
  const bash=chatScriptBash("designer",{name:"bash",description:"",parameters:{},async execute(_id:string,args:any){
    return args.command;
  }});
  expect(await bash.execute("x",{command:"printf x | wc -c"})).toMatch(/^bash '/);
  expect(await bash.execute("x",{command:"printf 'a|b'"})).toBe("printf 'a|b'");
});
