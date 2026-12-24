import { describe, it, expect, vi } from "vitest";
import { askFreeEssenceModel, ESSENCE_FREE_REF } from "../src/runtime/essenceFreeModel.js";
const id = "subq-savant-1.4-free";
const free = {id, cost:{text:{input:{price:0},output:{price:0}}}};
const sdk = {provider:"opencode-go",id,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
function deps(rows:unknown[], model:unknown=sdk){
 const request=vi.fn(async()=>new Response(JSON.stringify({data:rows}),{status:200}));
 const completeSimple=vi.fn(async(..._args:any[])=>({stopReason:"stop",content:[{type:"text",text:"ТЕЗИС: синтетический факт"}]}));
 const runtime=vi.fn(async()=>({getModel:vi.fn(()=>model),completeSimple}));
 return {request, runtime, completeSimple};
}
describe("journal free route",()=>{
 it("calls only exact free Go model with an ordinary synthetic prompt",async()=>{
  const dep=deps([free]);expect(await askFreeEssenceModel(ESSENCE_FREE_REF,"system","synthetic",dep)).toContain("ТЕЗИС");
  expect(dep.completeSimple).toHaveBeenCalledTimes(1);
  expect(dep.completeSimple.mock.calls[0][0]).toEqual(sdk);
  expect(dep.completeSimple.mock.calls[0][2]).toMatchObject({reasoning:"low",maxTokens:2_000});
 });
 it.each(["length","aborted","error","toolUse",undefined])("rejects incomplete output (%s), even if it already has a valid line",async(stopReason)=>{
  const dep=deps([free]);
  dep.completeSimple.mockResolvedValueOnce({stopReason:stopReason as string,content:[{type:"text",text:"ТЕЗИС: неполный ответ"}]});
  await expect(askFreeEssenceModel(ESSENCE_FREE_REF,"system","synthetic".repeat(900),dep)).rejects.toThrow();
  expect(dep.completeSimple).toHaveBeenCalledTimes(1);
 });
 it("accepts a complete answer after a long synthetic transcript and ignores reasoning blocks",async()=>{
  const dep=deps([free]);
  dep.completeSimple.mockResolvedValueOnce({stopReason:"stop",content:[{type:"thinking",text:"internal reasoning"},{type:"text",text:"ТЕЗИС: факт\nДЕЙСТВИЕ: проверка\nОТКРЫТО: пример"}]});
  expect(await askFreeEssenceModel(ESSENCE_FREE_REF,"system","synthetic".repeat(800),dep)).toBe("ТЕЗИС: факт\nДЕЙСТВИЕ: проверка\nОТКРЫТО: пример");
 });
 it.each([{rows:[]},{rows:[{...free,cost:{text:{input:{price:0.01},output:{price:0}}}}]},{rows:[{id}]}])("does not send chat if pricing is missing or paid",async({rows})=>{
  const dep=deps(rows);await expect(askFreeEssenceModel(ESSENCE_FREE_REF,"system","synthetic",dep)).rejects.toThrow();expect(dep.completeSimple).not.toHaveBeenCalled();
 });
 it("refuses a different provider, nonzero cached price or unapproved reference",async()=>{
  for(const m of [{...sdk,provider:"opencode"},{...sdk,cost:{...sdk.cost,cacheRead:0.01}}]){
   const dep=deps([free],m);await expect(askFreeEssenceModel(ESSENCE_FREE_REF,"system","synthetic",dep)).rejects.toThrow();expect(dep.completeSimple).not.toHaveBeenCalled();
  }
  const dep=deps([free]);await expect(askFreeEssenceModel("opencode-go/paid","system","synthetic",dep)).rejects.toThrow();expect(dep.request).not.toHaveBeenCalled();
 });
});
