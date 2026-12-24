import { describe, expect, it } from "vitest";
import { compileOpenUI, openUIInstruction, retireLegacyOpenUIFences } from "../src/lib/openUI.js";

describe("контекстный OpenUI: официальный parser в нативный каталог", () => {
  it.each([
    ['Chart({title:"Температура воды",kind:"line",unit:"°C",points:[{x:"Утро",y:18},{x:"Вечер",y:22}]})',"chart"],
    ['Compare({title:"Объективы",left:{label:"А",value:"400 г"},right:{label:"Б",value:"650 г"}})',"compare"],
    ['Chain({links:[{label:"Вход",state:"done"},{label:"Результат",state:"future"}]})',"chain"],
    ['Checklist({title:"Подготовка поездки",items:[{text:"Забронировать",done:false}]})',"checklist"],
    ['CalendarGrid({month:"2026-12",cells:[{date:"2026-12-05",count:2}]})',"calendar_grid"],
  ])("поддерживает тематику данных, а не только работу: %s", (call, type) => {
    const result = compileOpenUI("root = Stack([view])\nview = " + call);
    expect(result.errors).toEqual([]);
    expect(result.widgets).toHaveLength(1);
    expect(result.widgets[0].type).toBe(type);
  });
  it("один компонент без искусственного контейнера тоже является интерфейсом", () => {
    const result=compileOpenUI('root = Chart({points:[{x:"А",y:7}]})');
    expect(result.errors).toEqual([]);
    expect(result.widgets).toEqual([{type:"chart",points:[{x:"А",y:7}]}]);
  });
  it("сохраняет порядок композиции и фактические данные", () => {
    const result = compileOpenUI('root = Stack([a,b])\na = Chart({points:[{x:"А",y:7}]})\nb = Checklist({items:[{text:"Прочитать"}]})');
    expect(result.widgets.map(x=>x.type)).toEqual(["chart","checklist"]);
    expect(result.widgets[0].points).toEqual([{x:"А",y:7}]);
  });
  it.each([
    'root = Stack([Map({address:"X"})])',
    'root = Stack([Chart({points:[{x:"А",y:"семь"}]})])',
    'root = Stack([Chart({points:[{x:"А",y:1e999}]})])',
    'root = Stack([Checklist({items:[{text:"x"}],api:"/tasks"})])',
    'root = Stack([Chart({points:[]})])',
    'root = Stack([missing])',
    'root = Stack([Chart({points:[{x:"А",y:7}]})',
    'root = Stack([Chart({points:[{x:"А",y:7}]})])\nq = Query("delete",{})',
    '$x = 2\nroot = Stack([Chart({points:[{x:"А",y:$x}]})])',
    'root = Stack([Weather({temperature:1})])',
  ])("не выдаёт частичный интерфейс при неверной программе %s", program => {
    const result = compileOpenUI(program);
    expect(result.widgets).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
  });
  it("оставляет закрытый и оборванный OpenUI только кодом", () => {
    const program = 'root = Stack([Chart({points:[{x:"А",y:7}]})])';
    const result = retireLegacyOpenUIFences("До\n```openui\n"+program+"\n```\nПосле");
    expect(result).toBe("До\n```text\n"+program+"\n```\nПосле");
    expect(retireLegacyOpenUIFences("Просто текст")).toBe("Просто текст");
    expect(retireLegacyOpenUIFences('```text\nroot = Stack([])\n```')).toBe('```text\nroot = Stack([])\n```');
    expect(retireLegacyOpenUIFences("```openui\n"+program)).toBe("```text\n"+program);
  });
  it("не даёт потребителю изменить кэш результата", () => {
    const program='root = Stack([Chart({points:[{x:"А",y:7}]})])';
    compileOpenUI(program).widgets[0].type="changed";
    expect(compileOpenUI(program).widgets[0].type).toBe("chart");
  });
  it("каталог не навязывает график и сохраняет цель текущего запроса", () => {
    const prompt=openUIInstruction();
    expect(prompt).toContain("текущего запроса");
    expect(prompt).toContain("обычный текст");
    expect(prompt).not.toContain("Compare(data)");
    expect(prompt).toContain("openui-swift");
    expect(prompt).toContain("Chart");
    expect(prompt).not.toContain("Weather(");
    expect(prompt.length).toBeLessThan(14000);
  });
});
