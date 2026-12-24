import {expect,it} from "vitest";
import {resolveServerChatAnswer} from "../src/lib/serverChatAnswer.js";
import {inspectPhoneOpenUIReply} from "../src/lib/phoneOpenUIReply.js";
import {historyBlocksV1} from "../src/lib/chatV1/historyBlocksV1.js";

it.each(["Покажи квалификацию Монцы 2025","Покажи результаты квалификации в Монце в 2025 году.","Монца 2025: квалификация"])(
  "uses verified numbers and the existing Swift catalog for %s",text=>{
    const answer=resolveServerChatAnswer(text);
    expect(answer).not.toBeNull();
    const inspected=inspectPhoneOpenUIReply(answer!.text);
    expect(inspected.errors).toEqual([]);
    expect(inspected.programs).toHaveLength(1);
    expect(inspected.programs[0]).toContain("ПОУЛ · МАКС ФЕРСТАППЕН");
    expect(inspected.programs[0]).toContain('["4","Леклер","1:19.007","+0.215"]');
    expect(inspected.programs[0]).toContain('"Q1","VER":79.455,"NOR":79.517');
    expect(historyBlocksV1(answer!.text).map(x=>x.type)).toEqual(["text","text"]);
});
it.each(["Квалификация Монцы 2024","Покажи гонку в Монце 2025","Квалификация Монцы","Сравни квалификацию Монцы 2025 с Баку","Покажи квалификацию Монцы 2025 и объясни тактику","Покажи квалификацию Монцы 2025 @архитектор","/openui-demo f1"])(
  "does not intercept a different request: %s",text=>expect(resolveServerChatAnswer(text)).toBeNull());
