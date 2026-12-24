import { describe, it, expect } from "vitest";
import { ALL_WIDGET_TYPE_SPECS, validateWidgetBlock, widgetExample, MAX_ROUTE_POINTS } from "../src/lib/widgetContract.js";

describe("map/route", () => {
  it("оба типа в каталоге", () => {
    const types = ALL_WIDGET_TYPE_SPECS.map(s => s.type);
    expect(types).toContain("map");
    expect(types).toContain("route");
  });
  it("route валиден", () => {
    const block = { type: "route", from: "Колизей", to: "Ватикан", mode: "foot",
      distance_km: 3.81, duration_min: 51, points: [{ lat: 41.89, lon: 12.49 }, { lat: 41.9, lon: 12.45 }] };
    expect(validateWidgetBlock(block)).toEqual([]);
  });
  it("широта вне диапазона — ошибка", () => {
    const bad = validateWidgetBlock({ type: "map", points: [{ lat: 200, lon: 12 }] });
    expect(bad.some(p => p.path.includes("lat"))).toBe(true);
  });
  it("пустые точки — ошибка", () => {
    expect(validateWidgetBlock({ type: "route", from: "a", to: "b", mode: "car", points: [] }).length).toBeGreaterThan(0);
  });
  it("точки сверх лимита обрезаются без ошибки", () => {
    const pts = Array.from({ length: 1000 }, (_, i) => ({ lat: 41 + i / 100000, lon: 12 }));
    const block: any = { type: "route", from: "a", to: "b", mode: "foot", points: pts };
    expect(validateWidgetBlock(block)).toEqual([]);
    expect(block.points.length).toBe(MAX_ROUTE_POINTS);
  });
  it("образец блока есть", () => {
    expect(widgetExample("map")).toContain("points");
    expect(widgetExample("route")).toContain("mode");
  });
});
