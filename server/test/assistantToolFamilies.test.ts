import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { assistantChatReadStarter, assistantToolFamilies } from "../src/runtime/assistantToolFamilies.js";

it("merges skills and keeps only operations available to this session", async () => {
  const execute=vi.fn(async()=>({ok:true}));
  const tools=assistantToolFamilies([
    {name:"taskflow_skills",description:"Список навыков",parameters:Type.Object({}),execute},
    {name:"taskflow_plan_read",description:"План",parameters:Type.Object({id:Type.String()}),execute},
  ]);
  const skill=tools.groups.find(t=>t.name==="taskflow_skill")!;
  expect(tools.visible.has("taskflow_skills")).toBe(false);
  await skill.execute("s",{action:"list"});
  expect(execute).toHaveBeenCalledWith("s",{},undefined,undefined);
  await expect(skill.execute("s",{action:"use"})).rejects.toThrow();
  const plan=tools.groups.find(t=>t.name==="taskflow_plan")!;
  await expect(plan.execute("p",{action:"read",args:{}})).rejects.toThrow();
});

it("routes the two restart forms through their original handlers", async () => {
  const own=vi.fn(async()=>({own:true}));
  const general=vi.fn(async()=>({general:true}));
  const parameters=Type.Object({subtask_id:Type.String(),reason:Type.String()});
  const result=assistantToolFamilies([
    {name:"taskflow_restart_own_slot",description:"Свой слот",parameters,execute:own},
    {name:"taskflow_slot_restart",description:"Слот",parameters:Type.Intersect([parameters,Type.Object({role:Type.String()})]),execute:general},
    {name:"taskflow_runtime",description:"Состояние",parameters:Type.Object({}),execute:general},
  ]);
  const slot=result.groups.find(t=>t.name==="taskflow_slot")!;
  await expect(slot.execute("1",{action:"restart",subtask_id:"s",reason:"r"})).resolves.toEqual({own:true});
  await expect(slot.execute("2",{action:"restart",subtask_id:"s",reason:"r",role:"qa"})).resolves.toEqual({general:true});
  expect(result.visible.has("taskflow_restart_own_slot")).toBe(false);
  expect([...result.visible].filter(name=>name==="taskflow_runtime")).toHaveLength(1);
});

it("does not advertise a get or list action backed only by an older group", ()=>{
  const execute=vi.fn();
  const old=Type.Object({action:Type.String(),args:Type.Optional(Type.Object({}))});
  const result=assistantToolFamilies([
    {name:"taskflow_slot",description:"Старая группа",parameters:old,execute},
    {name:"taskflow_slot_status",description:"Статус",parameters:Type.Object({id:Type.String()}),execute},
  ]);
  expect(result.groups.find(tool=>tool.name==="taskflow_slot")?.description).toBe("status: id");
});

it("keeps the read-only recall action directly visible without breaking legacy grouped recall",async()=>{
 const execute=vi.fn(async()=>({ok:true}));
 const recall={name:"taskflow_recall",description:"Read memory",parameters:Type.Object({query:Type.String()}),execute};
 const result=assistantToolFamilies([recall]);
 expect(assistantChatReadStarter(result)).toEqual(["taskflow_recall"]);
 expect(assistantChatReadStarter(assistantToolFamilies([]))).toEqual([]);
 const compatibility=result.groups.find(t=>t.name==="taskflow_memory")!;
 await compatibility.execute("legacy",{action:"recall",args:{query:"saved task"}});
 expect(execute).toHaveBeenCalledWith("legacy",{query:"saved task"},undefined,undefined);
});
