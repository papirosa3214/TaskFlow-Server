import { describe, expect, it } from "vitest";
import {
  colleaguesFromCalls,
  compactionThresholds,
  safeRelativePath,
} from "../src/runtime/chatThreadResources.js";

describe("пороги сжатия треда", () => {
  it("считает по реальному окну и не поднимает high выше безопасного входа", () => {
    const result = compactionThresholds({ windowTokens: 200_000, mandatoryTokens: 20_000 });
    expect(result.status).toBe("confirmed");
    expect(result.highTokens).not.toBeNull();
    expect(result.lowTokens).not.toBeNull();
    expect(result.safeInputTokens).not.toBeNull();
    expect(result.highTokens!).toBeLessThanOrEqual(result.safeInputTokens!);
    expect(result.lowTokens!).toBeLessThan(result.highTokens!);
    expect(result.fits).toBe(true);
  });

  it("без окна модели порогов не выдумывает", () => {
    const result = compactionThresholds({ windowTokens: null, mandatoryTokens: 12_000 });
    expect(result).toMatchObject({ highTokens: null, lowTokens: null, safeInputTokens: null, status: "unknown" });
    expect(result.reason).toBeTruthy();
  });

  it("без измерения обязательных слоёв порогов не выдумывает", () => {
    const result = compactionThresholds({ windowTokens: 128_000, mandatoryTokens: null });
    expect(result.status).toBe("unknown");
    expect(result.highTokens).toBeNull();
  });

  it("обязательное больше окна — fits=false и причина, а не тихий ноль", () => {
    const result = compactionThresholds({ windowTokens: 8_000, mandatoryTokens: 9_000 });
    expect(result.status).toBe("confirmed");
    expect(result.fits).toBe(false);
    expect(result.reason).toBeTruthy();
  });
});

describe("безопасный путь внутри рабочей папки", () => {
  const root = "/home/taskflow/Projects/New-Todoist-live/workspace/chat-1";

  it("обычный относительный путь проходит", () => {
    expect(safeRelativePath(root, "docs/report.md")).toBe("docs/report.md");
  });

  it("выход вверх запрещён", () => {
    expect(safeRelativePath(root, "../secret.txt")).toBeNull();
    expect(safeRelativePath(root, "docs/../../etc/passwd")).toBeNull();
  });

  it("абсолютный путь и NUL запрещены", () => {
    expect(safeRelativePath(root, "/etc/passwd")).toBeNull();
    expect(safeRelativePath(root, "docs/a\0b.md")).toBeNull();
  });

  it("без рабочей папки листинга нет", () => {
    expect(safeRelativePath(null, "docs")).toBeNull();
  });

  it("корень папки — пустой путь, а не null", () => {
    expect(safeRelativePath(root, ".")).toBe("");
  });
});

describe("коллеги треда", () => {
  it("считает фактические обращения и исключает собственную роль", () => {
    const result = colleaguesFromCalls(
      [
        { role: "researcher", direction: "outgoing" },
        { role: "researcher", direction: "outgoing" },
        { role: "designer", direction: "incoming" },
        { role: "hermes", direction: "outgoing" },
        { role: null, direction: "outgoing" },
      ],
      "hermes",
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ roleID: "researcher", direction: "outgoing", count: 2 });
    expect(result[1]).toMatchObject({ roleID: "designer", direction: "incoming", count: 1 });
  });

  it("префиксы role_ и u- — та же роль и в коллег не попадают", () => {
    const result = colleaguesFromCalls(
      [
        { role: "role_hermes", direction: "outgoing" },
        { role: "u-hermes", direction: "outgoing" },
        { role: "role_designer", direction: "incoming" },
      ],
      "role_hermes",
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ roleID: "designer", direction: "incoming", count: 1 });
  });

  it("без обращений список пуст, участники чата не подставляются", () => {
    expect(colleaguesFromCalls([], "hermes")).toEqual([]);
  });
});
