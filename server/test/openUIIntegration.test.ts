import { describe, expect, it } from "vitest";
import { chatBlocks } from "../src/lib/chatBlocks.js";
import { markdownSegmentsV1 } from "../src/lib/chatV1/markdownSegmentsV1.js";
import { normalizeWidgetBlocks } from "../src/lib/widgetNormalize.js";
import { roleSystemText } from "../src/runtime/roleContextSources.js";
import { checklistWidgetsOf } from "../src/lib/chatChecklist.js";
const program='root = Stack([c,p])\nc = Chart({title:"Стоимость билетов",points:[{x:"Поезд",y:200}]})\np = Checklist({title:"Поездка",items:[{text:"Купить билет",done:false}]})';
const answer="По вашему запросу:\n```openui\n"+program+"\n```";
describe("Retired OpenUI chat path",()=>{
 it("encourages only the Swift SDK in new generated instructions",()=>{
  const prompt=roleSystemText();
  expect(prompt).not.toContain("{{OPENUI_COMPONENTS}}");
  expect(prompt).toContain("openui-swift");
  expect(prompt).not.toContain("Compare(data)");
 });
 it("does not stream an unfinished legacy program as a widget",()=>{
  expect(markdownSegmentsV1(answer.slice(0,-4),false)).toEqual([{kind:"text",markdown:"По вашему запросу:"}]);
 });
 it.each(["openui","OpenUI"," openui"])("disables %s in live, saved output and history",lang=>{
  const text=answer.replace("```openui","```"+lang);
  const saved=normalizeWidgetBlocks(text);
  expect(saved).toContain("```text");
  expect(chatBlocks(saved).every(x=>x.type!=="widget")).toBe(true);
  expect(markdownSegmentsV1(saved,true)).toEqual(markdownSegmentsV1(text,true));
  expect(checklistWidgetsOf(text)).toEqual([]);
 });
 it("does not let invalid or retired programs expose a competing checklist",()=>{
  const invalid="```openui\nroot = Map({address:1})\n```\n";
  const malformed="```widget\n{broken}\n```\n";
  const direct='\n```widget\n{"type":"checklist","title":"Обычный","items":[{"text":"Оставить"}]}\n```';
  for(const [prefix,key] of [[invalid,"2"],[invalid+malformed,"3"]]){
   const text=prefix+answer+direct;
   const widgets=markdownSegmentsV1(text,true).filter(x=>x.kind==="widget");
   expect(widgets.map(x=>String(x.widget_index))).toEqual([key]);
   expect(checklistWidgetsOf(text).map(x=>[x.title,x.widget_key])).toEqual([["Обычный",key]]);
  }
 });
});
