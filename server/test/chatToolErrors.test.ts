// Подсказки к отказам инструментов в чате Помощника (chatToolErrors.ts):
//   1) общая форма: специфичная подсказка → «Что делать: …», уже объяснённый
//      отказ не трогаем, незнакомый без инструкции получает общий совет;
//   2) основные отказы живого чата (сдача пункта плана, навык, офлайн-машина,
//      путь, режим чтения) получают точное действие;
//   3) mutate результата инструмента дописывает подсказку в content.
import { describe, expect, it } from "vitest";
import {
  appendChatErrorHintToResult,
  chatToolErrorHint,
  isAssistantChat,
  withChatToolErrorHint,
} from "../src/runtime/chatToolErrors.js";

describe("isAssistantChat", () => {
  it("только чат секретаря: с chatId и без taskId", () => {
    expect(isAssistantChat({ role: "secretary", chatId: "c1" })).toBe(true);
    expect(isAssistantChat({ role: "secretary", chatId: "c1", taskId: "t1" })).toBe(false);
    expect(isAssistantChat({ role: "secretary" })).toBe(false);
    expect(isAssistantChat({ role: "researcher", chatId: "c1" })).toBe(false);
  });
});

describe("withChatToolErrorHint", () => {
  it("сдача пункта плана: называет инструменты и verification", () => {
    const text = withChatToolErrorHint(
      "taskflow_work_item_submit",
      "Нужна отдельная успешная проверка: прочитай итог после последнего действия.",
    );
    expect(text).toContain("Что делать:");
    expect(text).toContain("taskflow_chat_read");
    expect(text).toContain("verification");
  });

  it("замечание проверяющего: новое действие после замечания", () => {
    const text = withChatToolErrorHint(
      "taskflow_work_item_submit",
      "Нужна отдельная успешная проверка: выполни новое действие по пункту после замечания проверяющего.",
    );
    expect(text).toContain("после замечания по пункту сделай новое действие");
  });

  it("не установленный навык: штатный список", () => {
    const text = withChatToolErrorHint("taskflow_use_skill", "Навык не установлен у этой роли: codebase-inspection");
    expect(text).toContain("taskflow_skill");
    expect(text).toContain("action=list");
  });

  it("повторный навык: не вызывать снова", () => {
    const text = withChatToolErrorHint(
      "taskflow_use_skill",
      "Навык «repo-delivery» уже применён в этом ходу с теми же аргументами; повторный вызов запрещён.",
    );
    expect(text).toContain("повторный вызов не нужен");
  });

  it("офлайн-машина: taskflow_hosts и не повторять сразу", () => {
    const text = withChatToolErrorHint("taskflow_host_bash", "машина «server-110» сейчас офлайн");
    expect(text).toContain("taskflow_hosts");
    expect(text).toContain("не повторяй");
  });

  it("файл вне рабочей папки и путь вне корня проекта", () => {
    expect(withChatToolErrorHint("taskflow_script", "Файл вне доступной рабочей папки: /tmp/x.mjs")).toContain(
      "Ищи в выбранной рабочей папке",
    );
    expect(withChatToolErrorHint("taskflow_host_ls", "Путь выходит за разрешённую папку проекта")).toContain(
      "taskflow_hosts",
    );
  });

  it("режим чтения: что использовать для запуска и изменений", () => {
    const text = withChatToolErrorHint(
      "taskflow_inspect",
      "команда не входит в список чтения: команда «node» не в белом списке",
    );
    expect(text).toContain("taskflow_script");
    expect(text).toContain("taskflow_host_bash");
  });

  it("отказ с уже готовой инструкцией не обрастает вторым советом", () => {
    const original =
      "У проекта карточки нет репозитория на машине. Вызови taskflow_hosts и передай project_id нужного проекта.";
    expect(withChatToolErrorHint("taskflow_host_bash", original)).toBe(original);
  });

  it("отказ с «Что делать:» не меняется", () => {
    const original = "нет доступа. Что делать: скажи владельцу.";
    expect(withChatToolErrorHint("taskflow_status", original)).toBe(original);
  });

  it("незнакомый отказ без инструкции получает общий совет", () => {
    const text = withChatToolErrorHint("taskflow_status", "HTTP 500");
    expect(text).toContain("Что делать:");
    expect(text).toContain("не повторяй тот же вызов");
  });
});

describe("chatToolErrorHint", () => {
  it("scope памяти — перечисляет допустимые значения и пример", () => {
    const hint = chatToolErrorHint("taskflow_remember", "POST /api/memories → 400: scope: team | role | project");
    expect(hint).toContain("role, team, project");
    expect(hint).toContain("Пример");
  });
});

describe("appendChatErrorHintToResult", () => {
  it("дописывает подсказку в текстовые части результата один раз", () => {
    const result = { content: [{ type: "text", text: "машина «server-110» сейчас офлайн" }] };
    expect(appendChatErrorHintToResult(result, "taskflow_host_bash")).toBe(true);
    expect(result.content[0].text).toContain("Что делать:");
    const once = result.content[0].text;
    expect(appendChatErrorHintToResult(result, "taskflow_host_bash")).toBe(false);
    expect(result.content[0].text).toBe(once);
  });

  it("не трогает не-текстовые части", () => {
    const result = { content: [{ type: "image", data: "…" }] };
    expect(appendChatErrorHintToResult(result, "taskflow_status")).toBe(false);
    expect(result.content[0]).toEqual({ type: "image", data: "…" });
  });
});

it.each(["taskflow_memory","taskflow_recall"])("missing %s tells the assistant which tool to use",tool=>{
  const message=withChatToolErrorHint(tool,"Tool taskflow_memory not found");
  expect(message).toContain("Используй taskflow_recall с тем же query.");
  expect(message).not.toContain("исправь аргументы");
});
it("status without ID distinguishes a missing request from a status check",()=>{
  const text=withChatToolErrorHint("taskflow_secret_status",'Validation failed for tool "taskflow_secret_status":\n  - secret_request_id: missing');
  expect(text).toContain("taskflow_secret_request");
  expect(text).toContain("Значение секрета не проси в чате.");
});
