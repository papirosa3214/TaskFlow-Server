import { describe, expect, it, vi } from "vitest";
import { ChatWorkCycle, appliesToWorkCycle } from "../src/runtime/chatWorkCycle.js";

function fixture() {
  const state = { item: "", revision: 1, waiting: false, blocked: false, pending: false };
  const cycle = new ChatWorkCycle(() => state);
  const execute = vi.fn(async () => ({ content: [] }));
  const call = (name: string, args = {}, run: () => Promise<any> = execute) => cycle.run(name, args, run);
  const done = () =>
    call("taskflow_work_item_submit", {
      item_id: state.item,
      verification: "Сверил итоговый файл с ожидаемым",
    });
  return { state, cycle, call, done, execute };
}

describe("рабочий цикл чата", () => {
  it("засчитывает пакетное чтение каждого изменённого файла", async () => {
    const { state, call, done } = fixture();
    state.item = "a";
    await call("edit", { path: "/a.ts" });
    await call("edit", { path: "/b.ts" });
    await call("read", { paths: ["/a.ts", "/b.ts"] });
    await expect(done()).resolves.toBeDefined();
  });
  it("не засчитывает неуспешное пакетное чтение", async () => {
    const { state, call, done } = fixture();
    state.item = "a";
    await call("edit", { path: "/a.ts" });
    await call("read", { paths: ["/a.ts"] }, async () => ({ isError: true, content: [] }));
    await expect(done()).rejects.toThrow("прочитай");
  });
  it("изменение после пакетного чтения требует новой проверки", async () => {
    const { state, call, done } = fixture();
    state.item = "a";
    await call("edit", { path: "/a.ts" });
    await call("read", { paths: ["/a.ts"] });
    await call("edit", { path: "/a.ts" });
    await expect(done()).rejects.toThrow("прочитай");
  });
  it("не затрагивает карточки, другие режимы, служебные ходы и субагентов", () => {
    expect(appliesToWorkCycle({}, "chat")).toBe(true);
    expect(appliesToWorkCycle({}, "card")).toBe(false);
    for (const input of [
      { mode: "plan" },
      { mode: "goal" },
      { roleCallChild: true },
      { compactOnly: true },
      { goalId: "g" },
      { goalFormatRetryOnly: true },
    ])
      expect(appliesToWorkCycle(input, "chat")).toBe(false);
  });
  it("допускает поиск и работу без плана", async () => {
    const { call, cycle, execute } = fixture();
    await call("read");
    await call("edit");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(cycle.finalNotice()).toBeNull();
  });
  it("ставит на паузу при вопросе и разрешает работу после ответа", async () => {
    const { state, call, cycle } = fixture();
    state.item = "a";
    state.waiting = true;
    await expect(call("write")).rejects.toThrow("ответ");
    state.waiting = false;
    await call("write");
  });
  it("требует фактической проверки и её итога, сбрасывает при изменении", async () => {
    const { state, call, done } = fixture();
    state.item = "a";
    await call("edit");
    await expect(done()).rejects.toThrow("проверк");
    await call("read", {}, async () => ({ isError: true }));
    await expect(done()).rejects.toThrow("проверк");
    await call("read");
    await expect(call("taskflow_work_item_submit", { item_id: "a" })).rejects.toThrow("verification");
    await call("edit");
    await expect(done()).rejects.toThrow("проверк");
    await call("read");
    await done();
    state.item = "b";
    await expect(done()).rejects.toThrow("проверк");
    await call("taskflow_work_item_submit", { item_id: "b", outcome: "blocked" });
  });
  it("не сдаёт за работающего коллегу и не засчитывает параллельное чтение", async () => {
    const { state, call, done } = fixture();
    state.item = "a";
    let release!: () => void;
    const pending = call(
      "taskflow_call_role",
      {},
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await call("read");
    await expect(done()).rejects.toThrow("заверш");
    release();
    await pending;
    await expect(done()).rejects.toThrow("проверк");
    await call("taskflow_host_read");
    await done();
  });
});

it("после неудачной повторной проверки прежний успех уже не годится", async () => {
  const { state, call, done } = fixture();
  state.item = "a";
  await call("read");
  await call("read", {}, async () => ({ isError: true }));
  await expect(done()).rejects.toThrow("проверк");
});
it("проверяет выбор делегирования и не принимает старт фоновой роли за результат", async () => {
  const { state, cycle, call, done } = fixture();
  const schedule = vi.fn(),
    started = vi.fn();
  const runner = new ChatWorkCycle(() => state, { schedule, started });
  runner.operations([{ name: "taskflow_call_role", description: "", parameters: {}, execute: vi.fn() }]);
  const items = [{ id: "a" }, { id: "b" }];
  await expect(runner.run("taskflow_work_plan", { items }, async () => {})).rejects.toThrow("delegate_items");
  await runner.run("taskflow_work_plan", { items, delegate_items: ["a"] }, async () => {
    state.item = "a";
  });
  expect(schedule).toHaveBeenCalledWith(["a"]);
  await runner.run("taskflow_call_role", {}, async () => ({ details: { room_chat_id: "child" } }));
  expect(started).toHaveBeenCalledWith("a", "child");
  state.pending = true;
  await call("read");
  await expect(done()).rejects.toThrow("завершения");
  state.pending = false;
  await expect(done()).rejects.toThrow("проверк");
});

it("сдаёт пункт без вызова проверяющей модели", async () => {
  const { state } = fixture();
  state.item = "a";
  const workflow = { activate: vi.fn(), invalidate: vi.fn(), validateUpdate: vi.fn(), check: vi.fn() };
  const cycle = new ChatWorkCycle(() => state, undefined, undefined, workflow as any);
  const submit = vi.fn(async () => ({}));
  await cycle.run("read", { path: "docs/map.md" }, async () => ({ content: [{ type: "text", text: "карта проекта" }] }));
  await cycle.run("taskflow_work_plan", { items: [{ id: "a", title: "Разведка", state: "in_progress" }] }, async () => ({}));
  await cycle.run("taskflow_work_item_submit", { item_id: "a", result: "карта собрана", verification: "прочитал карту" }, submit);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(workflow.check).not.toHaveBeenCalled();
});

it("чтение чужого файла и служебного статуса не подтверждает правку", async () => {
  const { state, call, done } = fixture();
  state.item = "a";
  await call("edit", { path: "source.ts" });
  await call("read", { path: "notes.txt" });
  await call("taskflow_status");
  await expect(done()).rejects.toThrow("проверк");
  await call("read", { path: "source.ts" });
  await done();
});

it("проверяет все изменённые файлы и созданную заметку", async () => {
  const { state, call, done } = fixture();
  state.item = "a";
  await call("write", { path: "a" });
  await call("write", { path: "b" });
  await call("taskflow_doc_write", {}, async () => ({ content: [{ text: '{"id":"note"}' }] }));
  await call("read", { path: "b" });
  await expect(done()).rejects.toThrow("проверк");
  await call("read", { path: "a" });
  await call("taskflow_doc_read", { id: "other" });
  await expect(done()).rejects.toThrow("проверк");
  await call("taskflow_doc_read", { id: "note" });
  await done();
});

it("не смешивает одинаковые пути на разных машинах", async () => {
  const { state, call, done } = fixture();
  state.item = "a";
  const args = { machine: "mac", arguments: { path: "app.ts" } };
  await call("taskflow_host_edit", args);
  await call("taskflow_host_read", { ...args, machine: "other" });
  await expect(done()).rejects.toThrow("проверк");
  await call("taskflow_host_read", args);
  await done();
});

it("привязывает проверку bash к снятому сервером изменению файла", async () => {
  const { state, call, done } = fixture();
  state.item = "a";
  await call("bash", {}, async () => ({
    details: { taskflow_file_changes: { files: [{ path: "/tmp/result", after: "ok" }] } },
  }));
  await call("web_search");
  await expect(done()).rejects.toThrow("проверк");
  await call("read", { path: "/tmp/result" });
  await done();
});

it("MAK-285 требует разбить составное поручение и разрешает расширить разовую правку", async () => {
  const state = () => ({ item: "", revision: 0, waiting: false, blocked: false });
  const save = vi.fn(async () => ({}));
  const plan = new ChatWorkCycle(state, undefined, "PLAN");
  await expect(plan.run("taskflow_work_plan", { items: [{ id: "a" }] }, save)).rejects.toThrow("два");
  expect(save).not.toHaveBeenCalled();
  await plan.run("taskflow_work_plan", { items: [{ id: "a" }, { id: "b" }] }, save);
  const quick = new ChatWorkCycle(state, undefined, "QUICK");
  await quick.run("taskflow_work_plan", { items: [{ id: "a" }] }, save);
  await quick.run("taskflow_work_plan", { items: [{ id: "a" }, { id: "b" }] }, save);
  expect(save).toHaveBeenCalledTimes(3);
});

it.each(["PLAN", "QUICK"] as const)("не навязывает чек-лист при классификации %s", async (route) => {
  const state = { item: "", revision: 0, waiting: false, blocked: false };
  const cycle = new ChatWorkCycle(() => state, undefined, route);
  expect(cycle.finalNotice()).toBeNull();
  state.waiting = true;
});

it("принимает фрагменты поиска и сохраняет их после просмотра статуса Git", async () => {
  const { state, call, done } = fixture();
  state.item = "a";
  const found = () => Promise.resolve({content:[{type:"text",text:"src/example.ts:2:const value = 0"}],details:{sourceMatches:true}});
  await call("taskflow_git_status");
  await expect(done()).rejects.toThrow("проверк");
  await call("taskflow_code_search", {}, found);
  await call("taskflow_git_status");
  await done();
  await call("read");
  await call("bash");
  await call("taskflow_git_status");
  await expect(done()).rejects.toThrow("проверк");
});

it("имена файлов, пустой поиск и статус Git не заменяют чтение изменённого файла", async () => {
  const { state, call, done } = fixture();
  state.item = "a";
  await call("taskflow_code_search", {files_only:true}, async () => ({details:{sourceMatches:false}}));
  await call("taskflow_code_search", {}, async () => ({details:{sourceMatches:false}}));
  await expect(done()).rejects.toThrow("проверк");
  await call("edit", {path:"src/changed.ts"});
  await call("taskflow_code_search", {}, async () => ({details:{sourceMatches:true}}));
  await call("taskflow_git_status");
  await expect(done()).rejects.toThrow("src/changed.ts");
  await call("read", {path:"src/changed.ts"});
  await call("taskflow_git_status");
  await done();
});

describe("MAK-341: skills are read-only and named bodies are factual evidence", () => {
  const skill = (name = "generative-ui-recipes") => async () => ({content:[{type:"text",text:JSON.stringify({skill:{name},instructions:"Проверенный текст навыка"})}]});
  it("allows catalog, a named skill and edits without a plan", async () => {
    const { call, cycle }=fixture();
    await call("taskflow_skills");
    await call("taskflow_skills",{category:"knowledge"});
    await call("taskflow_skills",{name:"generative-ui-recipes"},skill());
    await expect(call("edit")).resolves.toBeDefined();
  });
  it("can finish a read-only item with the matching successful skill body", async () => {
    const { state,call,done }=fixture();
    state.item="a";
    await call("taskflow_skills",{category:"knowledge"});
    await expect(done()).rejects.toThrow("проверк");
    await call("taskflow_skills",{name:"generative-ui-recipes"},skill("different"));
    await expect(done()).rejects.toThrow("проверк");
    await call("taskflow_skills",{name:"generative-ui-recipes"},skill());
    await expect(done()).resolves.toBeDefined();
  });
  it("does not substitute a skill body for verification of an edit", async () => {
    const { state,call,done }=fixture();
    state.item="a";
    await call("edit",{path:"result.txt"});
    await call("taskflow_skills",{name:"generative-ui-recipes"},skill());
    await expect(done()).rejects.toThrow("проверк");
    await call("read",{path:"result.txt"});
    await expect(done()).resolves.toBeDefined();
  });
});
