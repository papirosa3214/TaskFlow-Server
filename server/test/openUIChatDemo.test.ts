import {expect, it} from "vitest";
import {historyBlocksV1} from "../src/lib/chatV1/historyBlocksV1.js";
import {compileNativeOpenUI, type NativeNode} from "../src/lib/openUINative.js";
import {openUIDashboardDemoMessage, openUIDashboardDemoProgram, openUICalculatorDemoProgram} from "../src/lib/openUIDemo.js";

function nodes(root: NativeNode): NativeNode[] {
  return [root, ...Object.values(root.slots).flat().flatMap(nodes)];
}

it("keeps retired demo source in history without rendering it as widgets", () => {
  const blocks = historyBlocksV1(openUIDashboardDemoMessage);
  expect(blocks.map(block=>block.type)).toEqual(["text"]);
  expect(blocks[0]).toMatchObject({content:expect.stringContaining("@library dashboard")});
});

it("changes KPIs, chart and mix in one Dashboard without side effects", () => {
  const a = compileNativeOpenUI("dashboard", openUIDashboardDemoProgram);
  expect(a.errors).toEqual([]);
  const find = (root: NativeNode, name: string) => nodes(root).find(n => n.name === name)!;
  const picker = find(a.widget!.root,"PeriodPicker");
  expect(picker.events).toContain("change");
  const b = compileNativeOpenUI("dashboard", openUIDashboardDemoProgram, a.state, {node_id:picker.id,event:"change",value:"month"});
  expect(b.errors).toEqual([]);
  expect(b.effects).toEqual([]);
  expect(find(a.widget!.root,"Kpi").props.value).toBe(640000);
  expect(find(b.widget!.root,"Kpi").props.value).toBe(2380000);
  expect(find(b.widget!.root,"TimeSeries").props.labels).toHaveLength(4);
  expect(find(b.widget!.root,"Donut").props.values).toEqual([1460000,920000]);
  expect(find(b.widget!.root,"PeriodPicker").id).toBe(picker.id);
});

it("recomputes the calculator after changing tariff and seat count", () => {
  const compile = (state: Record<string, unknown> = {}, event?: Parameters<typeof compileNativeOpenUI>[3]) =>
    compileNativeOpenUI("intelligent", openUICalculatorDemoProgram, state, event);
  const a = compile();
  expect(a.errors).toEqual([]);
  const control = nodes(a.widget!.root).find(n => n.name === "SegmentedControl")!;
  const b = compile(a.state, {node_id:control.id,event:"change",value:"studio"});
  expect(b.errors).toEqual([]);
  expect(nodes(b.widget!.root).some(n => n.props.text === "5500 ₽")).toBe(true);
  const slider = nodes(b.widget!.root).find(n => n.name === "Slider")!;
  const c = compile(b.state, {node_id:slider.id,event:"change",value:7});
  expect(c.errors).toEqual([]);
  expect(nodes(c.widget!.root).some(n => n.props.text === "7700 ₽")).toBe(true);
  expect(c.effects).toEqual([]);
});
