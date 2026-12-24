import {expect,it} from "vitest";
import {chatBlocks} from "../src/lib/chatBlocks.js";
import {markdownSegmentsV1} from "../src/lib/chatV1/markdownSegmentsV1.js";
import {historyBlocksV1} from "../src/lib/chatV1/historyBlocksV1.js";
import {normalizeWidgetBlocks} from "../src/lib/widgetNormalize.js";
import {checklistWidgetsOf} from "../src/lib/chatChecklist.js";
import {openUIInstruction} from "../src/lib/openUI.js";
const fence=String.fromCharCode(96).repeat(3);
const block=(tag:string,body:string)=>fence+tag+"\n"+body+"\n"+fence;
const legacy=block("openui",'root = Checklist({title:"Старый",items:[{text:"Не выполнять",done:false}]})');
const f1=block(" OpenUI",'// @library f1\nroot = Stack([TextContent("F1", "h1")], "column", "m")');
const checklist=block("widget",JSON.stringify({type:"checklist",title:"Обычный",items:[{key:"x",text:"Оставить",done:false}]}));
const sdk=block("openui-swift",'root = Col([Text("SDK")])');

it("does not render a legacy converter or F1 in live, REST blocks or history",()=>{
  for(const old of [legacy,f1]){
    expect(chatBlocks(old).map(b=>b.type)).toEqual(["doc"]);
    expect(markdownSegmentsV1(old).map(b=>b.kind)).toEqual(["text"]);
    expect(historyBlocksV1(old).map(b=>b.type)).toEqual(["text"]);
    expect(checklistWidgetsOf(old)).toEqual([]);
  }
});
it("makes new legacy output inert without changing official SDK text",()=>{
  expect(normalizeWidgetBlocks(legacy+"\n"+f1+"\n"+sdk)).toBe(
    legacy.replace("openui","text")+"\n"+f1.replace(" OpenUI","text")+"\n"+sdk);
  expect(markdownSegmentsV1(sdk)).toEqual([{kind:"text",markdown:sdk}]);
  expect(openUIInstruction()).not.toContain("Compare(data)");
});
it("keeps historical checklist addresses without exposing OpenUI checklist actions",()=>{
  const text=legacy+"\n"+checklist;
  expect(markdownSegmentsV1(text,true).filter(x=>x.kind==="widget").map(x=>x.widget_index)).toEqual([1]);
  expect(checklistWidgetsOf(text).map(x=>[x.title,x.widget_key])).toEqual([["Обычный","1"]]);
});
