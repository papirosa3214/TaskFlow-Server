// Предел одного результата инструмента (этап 2 плана контекста, владелец
// 30.11.2026). Один вывод в 802k символов раньше входил в модель целиком:
// гигиена режет только СТАРЫЕ результаты, свежий уходит как есть.
//
// Проверяем то, что владелец назвал в приёмке этапа: большое не переполняет
// окно, ошибка в середине вывода остаётся доступной, ссылка живёт после
// перезапуска, а неудачное сохранение не выдаётся за успешное.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TOOL_RESULT_EDGE_CHARS,
  TOOL_RESULT_MAX_CHARS,
  TOOL_RESULT_IMAGE_CHARS,
  TOOL_RESULT_READ_MAX,
  artifactMeta,
  capToolResult,
  probeToolResultStore,
  pruneArtifacts,
  readArtifact,
  readArtifactForOwner,
  saveToolResult,
  searchArtifact,
  toolResultChars,
} from "../src/runtime/toolResultArtifact.js";
import {
  TOOL_RESULT_TOOL_NAME,
  __setToolResultCapForTests,
  readToolResultFor,
  withBuiltinResultCap,
  withToolResultCap,
} from "../src/runtime/toolResultCap.js";
import { createToolResultTool } from "../src/runtime/roleToolCatalog.js";

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-tool-result-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// ENOTDIR is deterministic on every OS and as root. Node 22 may hang
// indefinitely when recursively creating an absent directory under /proc.
function blockedDirectory(): string {
  const parent = path.join(dir, "ordinary-file");
  fs.writeFileSync(parent, "not a directory");
  return path.join(parent, "unwritable");
}

/** Результат инструмента в форме Pi. */
const resultOf = (text: string, extra: Record<string, unknown> = {}) => ({
  content: [{ type: "text", text }],
  isError: false,
  ...extra,
});

const textOf = (result: any): string => result.content.map((block: any) => block.text ?? "").join("");

/** Вывод на 802k символов с ошибкой в середине — как в исходных показателях. */
function hugeOutput(): string {
  const head = "НАЧАЛО-ВЫВОДА\n";
  const middle = "ERROR_IN_MIDDLE: сборка упала на шаге 7\n";
  const tail = "\nКОНЕЦ-ВЫВОДА";
  const filler = "x".repeat(802_000 - head.length - middle.length - tail.length);
  const half = Math.floor(filler.length / 2);
  return `${head}${filler.slice(0, half)}${middle}${filler.slice(half)}${tail}`;
}

describe("предел результата инструмента", () => {
  it("маленький вывод не трогает: тот же объект", () => {
    const result = resultOf("короткий вывод");
    expect(capToolResult(result, { maxChars: TOOL_RESULT_MAX_CHARS, dir })).toBe(result);
  });

  it("при лимите 4000 сохраняет больше полезного свежего текста, не превышая бюджет", () => {
    const middle = "ТОЧНАЯ_СТРОКА_В_СЕРЕДИНЕ";
    const original = "a".repeat(1450) + "СИГНАЛ_СЛЕВА" + "b".repeat(2900) + middle +
      "c".repeat(2850) + "СИГНАЛ_СПРАВА" + "d".repeat(1450);
    const scope = { role: "secretary", chatId: "synthetic-room", sessionId: "synthetic-session" };
    const capped = textOf(capToolResult(resultOf(original), { maxChars: 4_000, dir, tool:"bash", scope }));
    expect(capped).toContain("СИГНАЛ_СЛЕВА");
    expect(capped).toContain("СИГНАЛ_СПРАВА");
    expect(capped).not.toContain(middle);
    expect(capped.length).toBeLessThanOrEqual(4_000);
    const id = capped.match(/артефакт ([0-9a-f]{16,})/)?.[1];
    expect(id).toBeTruthy();
    expect(searchArtifact({ id:id!, dir, query:middle, scope }).matches[0]?.snippet).toContain(middle);
    expect(readArtifact({ id:id!, dir, scope, limit:16_000 }).text).toBe(original);
  });

  it("802k символов не входят в контекст целиком", () => {
    const capped = capToolResult(resultOf(hugeOutput()), { maxChars: 50_000, dir });
    const text = textOf(capped);
    expect(text.length).toBeLessThan(50_000 + 2_000);
    expect(text.startsWith("[вывод")).toBe(true);
    expect(text).toContain("802");
  });

  it("начало и конец вывода сохраняются как есть", () => {
    const text = textOf(capToolResult(resultOf(hugeOutput()), { maxChars: 50_000, dir }));
    expect(text).toContain("НАЧАЛО-ВЫВОДА");
    expect(text).toContain("КОНЕЦ-ВЫВОДА");
    expect(text).toContain("пропущено");
  });

  it("полный вывод сохраняется, ссылка содержит размер", () => {
    const original = hugeOutput();
    const capped = capToolResult(resultOf(original), { maxChars: 50_000, dir, tool: "host_bash" });
    const text = textOf(capped);
    const id = text.match(/артефакт ([0-9a-f]{16,})/)?.[1];
    expect(id).toBeTruthy();
    const file = path.join(dir, `${id}.txt`);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    expect(text).toContain(String(original.length));
  });

  it("ошибка в середине доступна поиском и диапазоном", () => {
    const original = hugeOutput();
    const id = textOf(capToolResult(resultOf(original), { maxChars: 50_000, dir })).match(
      /артефакт ([0-9a-f]{16,})/,
    )![1];
    const found = searchArtifact({ id, dir, query: "ERROR_IN_MIDDLE" });
    expect(found.matches.length).toBeGreaterThan(0);
    expect(found.matches[0].snippet).toContain("ERROR_IN_MIDDLE");
    expect(found.matches[0].offset).toBeGreaterThan(TOOL_RESULT_EDGE_CHARS);
    const part = readArtifact({ id, dir, offset: found.matches[0].offset, limit: 40 });
    expect(part.text).toContain("ERROR_IN_MIDDLE");
    expect(part.nextOffset).toBe(found.matches[0].offset + 40);
  });

  it("ссылку читают после перезапуска: чтение идёт из файла, не из памяти", () => {
    const original = "ф".repeat(70_000);
    const id = textOf(capToolResult(resultOf(original), { maxChars: 50_000, dir })).match(
      /артефакт ([0-9a-f]{16,})/,
    )![1];
    // Новый процесс не переживёт тест, но файл — источник; читаем заново по id.
    const part = readArtifact({ id, dir, offset: 69_900, limit: 100 });
    expect(part.text).toBe(original.slice(69_900, 70_000));
    expect(part.nextOffset).toBeNull();
  });

  it("неудачное сохранение не выдаётся за успешное", () => {
    const text = textOf(
      capToolResult(resultOf(hugeOutput()), { maxChars: 50_000, dir: blockedDirectory() }),
    );
    expect(text).toContain("НЕ сохранён");
    expect(text).not.toMatch(/артефакт [0-9a-f]{16,}/);
    expect(text).toContain("НАЧАЛО-ВЫВОДА");
  });

  it("обрезанный JSON не выдаётся за валидный", () => {
    const json = JSON.stringify({ items: Array.from({ length: 20_000 }, (_, i) => ({ id: i, title: "пункт ".repeat(3) })) });
    expect(json.length).toBeGreaterThan(50_000);
    const text = textOf(capToolResult(resultOf(json), { maxChars: 50_000, dir }));
    expect(() => JSON.parse(text)).toThrow();
    expect(text).toContain("не валидный JSON");
  });

  it("чужой id и обход пути не читаются", () => {
    expect(() => readArtifact({ id: "../../etc/passwd", dir })).toThrow();
    expect(() => readArtifact({ id: "нет-такого", dir })).toThrow();
  });

  it("служебные блоки результата не теряются", () => {
    const image = { type: "image", data: "AAA", mimeType: "image/png" };
    const capped = capToolResult(
      { content: [{ type: "text", text: hugeOutput() }, image], isError: true },
      { maxChars: 50_000, dir },
    );
    expect(capped.content.some((block: any) => block === image)).toBe(true);
    expect(capped.isError).toBe(true);
  });

  it("сохранение напрямую возвращает id и размер", () => {
    const saved = saveToolResult({ text: "полный вывод", tool: "host_bash", dir });
    expect(saved.chars).toBe("полный вывод".length);
    expect(fs.readFileSync(saved.path, "utf8")).toBe("полный вывод");
    expect(readArtifact({ id: saved.id, dir }).text).toBe("полный вывод");
  });

  it("блок с текстом не своего типа тоже режется, а не остаётся в контексте", () => {
    // Ревью 30.11.2026: раньше объём считался по любому блоку с полем text,
    // а резались только `type: "text"` — сводка врала, а мегабайт оставался.
    const result = { content: [{ type: "custom", text: "y".repeat(80_000) }], isError: false };
    const capped = capToolResult(result, { maxChars: 16_000, dir });
    expect(toolResultCharsOf(capped)).toBeLessThan(16_000 + 2_000);
    expect(textOf(capped)).toContain("артефакт");
  });

  it("content строкой тоже режется", () => {
    const capped = capToolResult({ content: "z".repeat(80_000), isError: false }, { maxChars: 16_000, dir });
    expect(typeof capped.content).toBe("object");
    expect(textOf(capped)).toContain("артефакт");
    expect(textOf(capped).length).toBeLessThan(16_000 + 2_000);
  });

  it("чтение не отдаёт больше потолка, даже если просят", () => {
    const saved = saveToolResult({ text: "q".repeat(TOOL_RESULT_READ_MAX * 2), dir });
    expect(readArtifact({ id: saved.id, dir, limit: TOOL_RESULT_READ_MAX * 10 }).text.length).toBe(TOOL_RESULT_READ_MAX);
  });

  it("проба приборa проверяет запись, чтение и поиск", () => {
    expect(probeToolResultStore(dir)).toEqual({ ok: true, reason: "запись, чтение и поиск работают" });
    // После пробы в каталоге ничего не остаётся: она убирает за собой.
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".txt"))).toEqual([]);
    const broken = probeToolResultStore(blockedDirectory());
    expect(broken.ok).toBe(false);
    expect(broken.reason).toContain("ошибка записи");
  });

  it("уборка убирает старое и вписывается в квоту", () => {
    const old = saveToolResult({ text: "o".repeat(1_000), dir });
    const fresh = saveToolResult({ text: "f".repeat(1_000), dir });
    const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(old.path, longAgo, longAgo);
    const byAge = pruneArtifacts({ dir, days: 7 });
    expect(byAge.removed).toBe(1);
    expect(fs.existsSync(old.path)).toBe(false);
    expect(fs.existsSync(fresh.path)).toBe(true);
    const byQuota = pruneArtifacts({ dir, days: 365, maxBytes: 10 });
    expect(byQuota.removed).toBeGreaterThan(0);
    expect(byQuota.bytes).toBeLessThanOrEqual(10);
  });
});

/** Сумма символов результата — тем же признаком, что и предел. */
function toolResultCharsOf(result: any): number {
  const content = result.content;
  if (typeof content === "string") return content.length;
  return content.reduce((sum: number, block: any) => sum + (typeof block?.text === "string" ? block.text.length : 0), 0);
}

describe("предел выводит чтение артефакта", () => {
  const big = "w".repeat(40_000);
  const makeTool = () => ({
    name: "host_bash",
    description: "проба",
    parameters: { type: "object", properties: { command: { type: "string" } } },
    execute: async () => ({ content: [{ type: "text", text: big }], isError: false }),
  });

  afterEach(() => {
    __setToolResultCapForTests(null);
  });

  it("при выключенном флаге результат не меняется", async () => {
    __setToolResultCapForTests(null);
    const result: any = await (withToolResultCap(makeTool()) as any).execute("1", { command: "ls" });
    expect(result.content[0].text).toBe(big);
  });

  it("при включённом флаге большой вывод приходит сводкой", async () => {
    __setToolResultCapForTests({ enabled: true, maxChars: 16_000 });
    const result: any = await (withToolResultCap(makeTool()) as any).execute("1", { command: "ls" });
    expect(result.content[0].text).toContain("артефакт");
    expect(result.content[0].text.length).toBeLessThan(20_000);
  });

  it("сбой предела не валит отработавший инструмент", async () => {
    __setToolResultCapForTests({ enabled: true, maxChars: 16_000 });
    // Нечитаемый каталог: сохранение упадёт, но вызов обязан отдать результат.
    process.env.TASKFLOW_TOOL_RESULTS_DIR = blockedDirectory();
    try {
      const result: any = await (withToolResultCap(makeTool()) as any).execute("1", { command: "ls" });
      expect(result.content[0].text).toContain("НЕ сохранён");
    } finally {
      delete process.env.TASKFLOW_TOOL_RESULTS_DIR;
    }
  });
});

describe("артефакт принадлежит своей сессии", () => {
  let scopeDir = "";
  const mine = { role: "developer", chatId: "chat-1", sessionId: "sess:chat-1" };
  const other = { role: "critic", chatId: "chat-2", sessionId: "sess:chat-2" };

  beforeEach(() => {
    scopeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-tool-scope-"));
  });
  afterEach(() => {
    fs.rmSync(scopeDir, { recursive: true, force: true });
  });

  it("свой артефакт читается, чужой — нет", () => {
    const saved = saveToolResult({ text: "секрет в выводе", tool: "host_bash", scope: mine, dir: scopeDir });
    expect(readArtifact({ id: saved.id, dir: scopeDir, scope: mine }).text).toBe("секрет в выводе");
    expect(() => readArtifact({ id: saved.id, dir: scopeDir, scope: other })).toThrow(/чужой сессии/);
    expect(() => readArtifact({ id: saved.id, dir: scopeDir, scope: undefined })).toThrow(/чужой сессии/);
    expect(() => searchArtifact({ id: saved.id, dir: scopeDir, query: "секрет", scope: other })).toThrow(/чужой сессии/);
  });

  it("область сверяется по всем полям, а не по одному", () => {
    const saved = saveToolResult({ text: "вывод", tool: "host_bash", scope: mine, dir: scopeDir });
    const sameChatOtherRole = { role: "critic", chatId: "chat-1", sessionId: "sess:chat-1" };
    expect(() => readArtifact({ id: saved.id, dir: scopeDir, scope: sameChatOtherRole })).toThrow(/чужой сессии/);
  });

  it("старый артефакт без карточки читается как раньше", () => {
    const saved = saveToolResult({ text: "без области", dir: scopeDir });
    expect(readArtifact({ id: saved.id, dir: scopeDir, scope: other }).text).toBe("без области");
  });
});

describe("инструмент чтения артефакта", () => {
  let scopeDir = "";
  const scope = { role: "developer", chatId: "chat-1", sessionId: "sess:chat-1" };

  beforeEach(() => {
    scopeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-tool-read-"));
    process.env.TASKFLOW_TOOL_RESULTS_DIR = scopeDir;
  });
  afterEach(() => {
    delete process.env.TASKFLOW_TOOL_RESULTS_DIR;
    fs.rmSync(scopeDir, { recursive: true, force: true });
  });

  it("находит ошибку в середине вывода и отдаёт кусок по смещению", () => {
    const text = `${"a".repeat(30_000)}ERROR_IN_MIDDLE${"b".repeat(30_000)}`;
    const saved = saveToolResult({ text, tool: "host_bash", scope, dir: scopeDir });
    const tool = createToolResultTool(scope);
    const found: any = readToolResultFor({ id: saved.id, query: "ERROR_IN_MIDDLE", scope });
    expect(found.kind).toBe("matches");
    expect(found.matches[0].snippet).toContain("ERROR_IN_MIDDLE");
    const part: any = readToolResultFor({ id: saved.id, offset: found.matches[0].offset, limit: 40, scope });
    expect(part.kind).toBe("part");
    expect(part.part.text).toContain("ERROR_IN_MIDDLE");
    // и тот же путь инструментом, а не модулем
    expect(tool.name).toBe("taskflow_tool_result");
  });

  it("инструмент отвечает текстом и ошибкой, а не падением", async () => {
    const saved = saveToolResult({ text: "т".repeat(20_000), tool: "host_bash", scope, dir: scopeDir });
    const tool: any = createToolResultTool(scope);
    const ok: any = await tool.execute("1", { id: saved.id, offset: 0, limit: 10 });
    expect(ok.content[0].text).toContain("т".repeat(10));
    expect(ok.details.next_offset).toBe(10);
    const broken: any = await tool.execute("3", { id: "нет-такого" });
    expect(broken.isError).toBe(true);
    expect(broken.content[0].text).toContain("недоступен");
  });

  it("сводка говорит, чем читать, а не запрещает", () => {
    // Ревью 30.11.2026, B2: раньше сводка сообщала «читать нельзя», и модель
    // не звала инструмент, ради которого всё делалось.
    __setToolResultCapForTests({ enabled: true, maxChars: 16_000 });
    try {
      const text = textOf(capToolResult({ content: [{ type: "text", text: "я".repeat(40_000) }] }, { maxChars: 16_000, dir: scopeDir }));
      expect(text).toContain(TOOL_RESULT_TOOL_NAME);
      expect(text).not.toContain("пока не может");
    } finally {
      __setToolResultCapForTests(null);
    }
  });

  it("читать кусок: модель видит смещение и конец, а не только текст", async () => {
    const saved = saveToolResult({ text: "ы".repeat(25_000), tool: "host_bash", scope, dir: scopeDir });
    const tool: any = createToolResultTool(scope);
    const first: any = await tool.execute("1", { id: saved.id, offset: 0, limit: 100 });
    expect(first.content[0].text).toContain("из 25000");
    expect(first.content[0].text).toContain("offset=100");
    const tail: any = await tool.execute("2", { id: saved.id, offset: 24_990, limit: 100 });
    expect(tail.content[0].text).toContain("конец вывода");
  });

  it("встроенные инструменты тоже под пределом, а сам читатель — нет", async () => {
    // Ревью 30.11.2026, B1: при переносе предела в каталог bash/read перестали
    // ограничиваться — а это и есть главный источник огромных выводов.
    __setToolResultCapForTests({ enabled: true, maxChars: 16_000 });
    try {
      const bash = {
        name: "bash",
        description: "команда",
        execute: async () => ({ content: [{ type: "text", text: "x".repeat(90_000) }], isError: false }),
      };
      const [capped]: any = withBuiltinResultCap([bash], scope);
      const result: any = await capped.execute("1", { command: "ls" });
      expect(result.content[0].text).toContain("артефакт");
      expect(result.content[0].text.length).toBeLessThan(20_000);

      const reader = { name: TOOL_RESULT_TOOL_NAME, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) };
      expect(withToolResultCap(reader, scope)).toBe(reader);
    } finally {
      __setToolResultCapForTests(null);
    }
  });

  it("чужой сессии инструмент не отдаёт ничего", async () => {
    const saved = saveToolResult({ text: "приватное", tool: "host_bash", scope, dir: scopeDir });
    const stranger: any = createToolResultTool({ role: "critic", chatId: "chat-9", sessionId: "sess:chat-9" });
    const result: any = await stranger.execute("1", { id: saved.id });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("чужой сессии");
    expect(JSON.stringify(result)).not.toContain("приватное");
  });
});

describe("точные выдачи и батч (MAK-158)", () => {
  let exactDir = "";
  const scope = { role: "developer", chatId: "chat-1", sessionId: "sess:chat-1" };
  beforeEach(() => {
    exactDir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-tool-exact-"));
  });
  afterEach(() => {
    fs.rmSync(exactDir, { recursive: true, force: true });
    __setToolResultCapForTests(null);
  });

  it("JSON со схемами не режется: обрезанный JSON = недоступные операции", async () => {
    __setToolResultCapForTests({ enabled: true, maxChars: 16_000 });
    const schemas = JSON.stringify({ ops: Array.from({ length: 500 }, (_, i) => ({ name: `taskflow_op_${i}`, parameters: { type: "object" } })) });
    const tool = {
      name: "taskflow_tools",
      execute: async () => ({ content: [{ type: "text", text: schemas }], isError: false }),
    };
    const wrapped: any = withToolResultCap(tool, scope);
    const result: any = await wrapped.execute("1", { category: "task" });
    expect(result.content[0].text).toBe(schemas);
    expect(() => JSON.parse(result.content[0].text)).not.toThrow();
  });

  it("полный текст навыка не режется", async () => {
    __setToolResultCapForTests({ enabled: true, maxChars: 16_000 });
    const skill = "# Навык\n" + "шаг инструкции\n".repeat(8_000);
    const tool = { name: "taskflow_skills", execute: async () => ({ content: [{ type: "text", text: skill }], isError: false }) };
    const result: any = await (withToolResultCap(tool, scope) as any).execute("1", { name: "report" });
    expect(result.content[0].text).toBe(skill);
    expect(result.content[0].text).toContain("шаг инструкции");
  });

  it("батч из десяти операций не теряет середину", () => {
    const blocks = Array.from({ length: 10 }, (_, i) => ({
      type: "text",
      text: `## ${i + 1}. операция\n${String(i).repeat(9_000)}\nИТОГ-${i + 1}`,
    }));
    const capped: any = capToolResult({ content: blocks, isError: false }, { maxChars: 16_000, dir: exactDir, tool: "taskflow_batch" });
    const texts = capped.content.filter((b: any) => b.type === "text").map((b: any) => b.text);
    const body = texts.join("\n");
    // Каждая из десяти операций осталась видна: и свой заголовок, и свой итог
    // в хвосте. Раньше середина (2…9) пропадала целиком.
    for (let i = 1; i <= 10; i += 1) {
      expect(body).toContain(`## ${i}. операция`);
      expect(body).toContain(`ИТОГ-${i}`);
    }
    expect(texts.length).toBeGreaterThanOrEqual(11);
    expect(body).toContain("10 блоков");
    expect(body.length).toBeLessThan(16_000 + 3_000);
    // И полный текст доступен: артефакт с идентификатором в заголовке.
    expect(body).toMatch(/артефакт [0-9a-f]{16,}/);
  });
});

describe("нетекстовые блоки (MAK-159)", () => {
  it("картинки считаются по оценке Pi, и лишние не летят целиком", () => {
    const img = (i: number) => ({ type: "image", data: "A".repeat(2_000_000), mimeType: "image/png", _i: i });
    const content = [{ type: "text", text: "скриншот ниже" }, ...Array.from({ length: 10 }, (_, i) => img(i))];
    expect(toolResultChars({ content })).toBe("скриншот ниже".length + 10 * TOOL_RESULT_IMAGE_CHARS);
    const capped: any = capToolResult({ content, isError: false }, { maxChars: 16_000, dir: "/tmp" });
    const kept = capped.content.filter((b: any) => b.type === "image");
    const notes = capped.content.filter((b: any) => b.type === "text" && b.text.includes("не передано"));
    // 16 000 / 4 800 = 3 картинки влезают, остальные заменены пометками.
    expect(kept.length).toBeLessThanOrEqual(3);
    expect(notes.length).toBeGreaterThanOrEqual(7);
    // В контексте остались ровно те картинки, что влезли: остальные байты
    // выброшены, а не спрятаны в пометке.
    const payload = JSON.stringify(capped);
    expect(payload.split("A".repeat(2_000_000)).length - 1).toBe(kept.length);
  });

  it("одна картинка в бюджете проходит как есть", () => {
    const one = { type: "image", data: "BBBB", mimeType: "image/png" };
    const result = { content: [{ type: "text", text: "коротко" }, one], isError: false };
    expect(capToolResult(result, { maxChars: 16_000, dir: "/tmp" })).toBe(result);
  });

  it("предел меньше оценки картинки — картинка всё равно доходит", () => {
    // Владелец 06.12.2026: настройка tool_result_max_chars=4000 меньше
    // TOOL_RESULT_IMAGE_CHARS=4800, и скриншот из чата не доходил до чтения.
    const one = { type: "image", data: "B".repeat(2_000_000), mimeType: "image/jpeg" };
    const content = [{ type: "text", text: "скриншот" }, one];
    const capped: any = capToolResult({ content, isError: false }, { maxChars: 4_000, dir: "/tmp" });
    expect(capped.content.filter((b: any) => b.type === "image")).toHaveLength(1);
    expect(capped.content.some((b: any) => b.type === "text" && String(b.text).includes("не передано"))).toBe(false);
  });

  it("инструмент без объектной схемы тоже под пределом", async () => {
    // Адаптеры (Composio, секретарь, инфрапанель) схемы роли не имеют, но
    // идут через каталог: предел не должен зависеть от схемы (M5).
    __setToolResultCapForTests({ enabled: true, maxChars: 16_000 });
    try {
      const adapter = {
        name: "composio_linear_search",
        execute: async () => ({ content: [{ type: "text", text: "z".repeat(80_000) }], isError: false }),
      };
      const wrapped: any = withToolResultCap(adapter, { role: "developer" });
      const result: any = await wrapped.execute("1", { query: "issue" });
      expect(result.content[0].text).toContain("артефакт");
      expect(result.content[0].text.length).toBeLessThan(20_000);
    } finally {
      __setToolResultCapForTests(null);
    }
  });
});

describe("владелец видит полный вывод (MAK-160)", () => {
  let ownerDir = "";
  const scope = { role: "developer", chatId: "chat-1", sessionId: "sess:chat-1" };
  beforeEach(() => {
    ownerDir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-tool-owner-"));
    process.env.TASKFLOW_TOOL_RESULTS_DIR = ownerDir;
  });
  afterEach(() => {
    delete process.env.TASKFLOW_TOOL_RESULTS_DIR;
    fs.rmSync(ownerDir, { recursive: true, force: true });
  });

  it("карточка артефакта отдаёт инструмент, операцию и область", () => {
    const saved = saveToolResult({ text: "вывод", tool: "host_bash", operation: "bash", scope, dir: ownerDir });
    const meta = artifactMeta(saved.id, ownerDir);
    expect(meta?.tool).toBe("host_bash");
    expect(meta?.operation).toBe("bash");
    expect(meta?.scope).toEqual(scope);
  });

  it("владелец читает то, что роли запрещено: область подставляется из карточки", () => {
    const text = `${"a".repeat(30_000)}ВАЖНОЕ-МЕСТО${"b".repeat(30_000)}`;
    const saved = saveToolResult({ text, tool: "host_bash", scope, dir: ownerDir });
    // Роль чужой сессии — отказ, владелец — читает.
    expect(() => readArtifact({ id: saved.id, dir: ownerDir, scope: { role: "critic" } })).toThrow(/чужой сессии/);
    const owner = readArtifactForOwner({ id: saved.id, dir: ownerDir, offset: 30_000, limit: 40 });
    expect(owner.text).toContain("ВАЖНОЕ-МЕСТО");
    expect(owner.chars).toBe(text.length);
  });

  it("несуществующий и кривой id не читаются", () => {
    expect(artifactMeta("нет-такого", ownerDir)).toBeNull();
    expect(artifactMeta("../../etc/passwd", ownerDir)).toBeNull();
    expect(() => readArtifactForOwner({ id: "0".repeat(24), dir: ownerDir })).toThrow();
  });
});
