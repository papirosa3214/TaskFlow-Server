import {expect, it, vi} from "vitest";
import {draftGoalIntake, explicitGoalFields} from "../src/lib/goalPlanDraft.js";

const goal="Результат: отчёт по двум примерам. Проверка: сравнить с образцом.";
it("requires a separate object field and retains a targeted owner answer",()=>{
 expect(explicitGoalFields(goal,"")).toEqual({outcome:"отчёт по двум примерам",scope:null,verification:"сравнить с образцом."});
 expect(explicitGoalFields(goal,"Объект: примеры A и B")).toMatchObject({scope:"примеры A и B"});
});

it("keeps local drafting separate from execution and rejects malformed output",async()=>{
 const fetch=vi.fn<typeof globalThis.fetch>(async()=>Response.json({done:true,message:{content:JSON.stringify({
  outcome:"Отчёт",scope:"Примеры А и Б",verification:"Сверить с образцом",research:null,steps:["Собрать отчёт","Сравнить итог"],
 })}}));
 expect(await draftGoalIntake(goal,"Объект: примеры A и B",null,fetch)).toMatchObject({steps:["Собрать отчёт","Сравнить итог"]});
 expect(fetch.mock.calls[0][0]).toBe("http://127.0.0.1:11434/api/chat");
 expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).not.toHaveProperty("tools");
 fetch.mockResolvedValueOnce(Response.json({done:true,message:{content:JSON.stringify({outcome:"подмена"})}}));
 expect(await draftGoalIntake(goal,"",null,fetch)).toMatchObject({fields:{scope:null},steps:[],research:null});
});
