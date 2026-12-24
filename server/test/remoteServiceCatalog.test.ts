import {describe,it,expect} from "vitest";
import {Type} from "typebox";
import {createRemoteServiceCatalog} from "../src/runtime/remoteServiceCatalog.js";
describe("remote service requests stay inside the server-owned catalog",()=>{
 it("copies only definitions and checks original parameters before execution",async()=>{
  let calls=0;
  const cat=createRemoteServiceCatalog([{name:"taskflow_recall",description:"fixture",parameters:Type.Object({query:Type.String()},{additionalProperties:false}),async execute(_id,args){calls++;return {content:[{type:"text",text:String(args.query)}]};}}]);
  expect(cat.services).toHaveLength(1);
  expect(JSON.stringify(cat.services)).not.toContain("execute");
  const signal=new AbortController().signal;
  await expect(cat.execute("taskflow_recall",{query:42},signal)).rejects.toThrow("Неверные параметры");
  await expect(cat.execute("taskflow_host_bash",{},signal)).rejects.toThrow("не назначен");
  expect(calls).toBe(0);
  expect(await cat.execute("taskflow_recall",{query:"q"},signal)).toEqual({content:[{type:"text",text:"q"}]});expect(calls).toBe(1);
 });
 it("refuses a host gateway tool even if accidentally supplied as a service",()=>{
  expect(()=>createRemoteServiceCatalog([{name:"taskflow_host_bash",description:"bad",parameters:Type.Object({}),async execute(){return {content:[]}}}])).toThrow("обходной");
 });
});
