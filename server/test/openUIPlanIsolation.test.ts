import { beforeEach, describe, expect, it, vi } from "vitest";
const work=vi.hoisted(()=>({read:vi.fn(),submit:vi.fn()}));
vi.mock("../src/lib/subtaskWorkPlan.js",()=>({
 readChatWorkPlans:work.read, submitChatWorkItem:work.submit,
 ChatItemSubmitError:class extends Error{},
}));
import { syncChecklistMarkWithPlan } from "../src/lib/chatChecklistPlanSync.js";
import { compileOpenUI } from "../src/lib/openUI.js";
beforeEach(()=>{
 work.read.mockReset().mockReturnValue([{role_id:"builder",items:[{id:"work-1",title:"Купить билет"}],outcomes:{}}]);
 work.submit.mockReset().mockReturnValue({view:{}});
});
describe("OpenUI: галочка нового плана не сдаёт чужой рабочий пункт по названию",()=>{
 it("сервер выдаёт новый checklist с устойчивыми ключами своего пространства",()=>{
  const result=compileOpenUI('root = Stack([Checklist({items:[{text:"Купить билет"}]})])');
  expect((result.widgets[0].items as any[])[0].key).toBe("openui:0");
 });
 it("новая отметка не вызывает сдачу даже при совпадающем названии",()=>{
  const result=syncChecklistMarkWithPlan({chatId:"chat",itemKey:"openui:0",label:"Купить билет",done:true,userId:"owner"});
  expect(result).toEqual({matched:false});
  expect(work.read).not.toHaveBeenCalled();
  expect(work.submit).not.toHaveBeenCalled();
 });
 it("прежняя явно связанная отметка сохраняет существующую семантику",()=>{
  const result=syncChecklistMarkWithPlan({chatId:"chat",itemKey:"work-1",label:"Купить билет",done:true,userId:"owner"});
  expect(result.matched).toBe(true);
  expect(work.submit).toHaveBeenCalledOnce();
 });
});
