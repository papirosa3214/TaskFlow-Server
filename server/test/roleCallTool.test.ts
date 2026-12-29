// Инструмент вызова роли как вызванной роли (taskflow_call_role).
//
// Покрывает:
//   1. Матрица прав: инструмент есть в каталоге только у Помощника и
//      Оркестратора, остальные роли его не видят.
//   2. Валидация аргументов: неизвестная роль, пустой вопрос, вызов самой
//      себя — понятная ошибка, ход роли не запускается.
//   3. Вложенный вызов запрещён: из роли роль не зовут (и в каталоге
//      вызванной роли инструмента нет).
//   4. Лимит: не больше 3 вызовов роли за ход вызывающей роли.
//   5. ФОНОВЫЙ РЕЖИМ (владелец 29.10.2026): вызов возвращается сразу, ход
//      вызванной роли не занимает ход вызывающей роли; выжимка приходит позже в
//      чат вызывающей роли и будит её через очередь.
//   6. КОРРЕКТИРОВКА НА ХОДУ: уточнение прерывает ход вызванной роли, роль
//      продолжает ту же работу с новым заданием.
//
// Ход вызванной роли в тестах не настоящий: раннер подменяется, поэтому сеть и
// модель не трогаются.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
const delegationMock = vi.hoisted(() => ({ judgeDelegation: vi.fn() }));
vi.mock("../src/runtime/delegationArbiter.js", () => ({ judgeDelegation: delegationMock.judgeDelegation }));
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { buildRoleToolCatalog } from "../src/runtime/roleToolCatalog.js";
import {
  createRoleCallTool,
  createRoleCallSteerTool,
  isRoleCallRun,
  pendingRoleCallRuns,
  resetAllRoleCallCounters,
  ROLE_CALL_TOOL,
  ROLE_CALL_STEER_TOOL,
  runAsRoleCall,
  ROLE_CALL_LIMIT,
  ROLE_CALL_STEER_LIMIT,
  callModelIssue,
  readRoleCallEvidence,
  type RoleCallRunner,
} from "../src/runtime/roleCallTool.js";
import { roleUserId } from "../src/roleRouting.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

const CHAT_ID = "role_call_chat";
const OWNER_ID = "u1";
const SECRETARY_ID = roleUserId("secretary");
const RESEARCHER_ID = roleUserId("researcher");

beforeAll(() => {
  migrate();
  runMigrations();
  seedRoleAccounts(db);
  db.prepare(
    "INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES(?,?,?,'!','agent','ai')",
  ).run(SECRETARY_ID, "Секретарь", "role-call-secretary@test.local");
  withOwnerChatCreation("u1",()=>db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by) VALUES(?,?,'group',?)").run(CHAT_ID,"Обращения вызванной роли","u1"));
  for (const member of ["u1", SECRETARY_ID, RESEARCHER_ID]) {
    db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(
      CHAT_ID,
      member,
    );
  }
  db.prepare("INSERT OR IGNORE INTO chat_messages(id,from_user_id,text,chat_id) VALUES(?,?,'Вызови роль для проверки',?)").run("role-call-message", "u1", CHAT_ID);
});

beforeEach(() => {
  resetAllRoleCallCounters();
  delegationMock.judgeDelegation.mockResolvedValue({scope:"within_plan",ownerIntent:"approved",approvalMessageIds:["role-call-message"],purpose:"context_isolation",prepared:true,expandsAccess:false,confidence:0.99});
});

/** Контекст хода вызывающей роли. */
function callerContext(role = "secretary") {
  return {
    actor: roleUserId(role),
    role,
    mode: "work",
    runId: `role-call-${role}`,
    chatId: CHAT_ID,
    messageId: "role-call-message",
  };
}

/** Подождать, пока состояние строки очереди изменится. */
const waitFor = async (predicate: () => boolean, ms = 8000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

/** Раннер-заглушка: ход роли не настоящий, ответ задан заранее. */
function stubRunner(answer = "Разбор готов: шаг контракта не меняем.") {
  const calls: Array<{
    role: string;
    roleId: string;
    chatId: string;
    prompt: string;
    sessionId: string | null | undefined;
    model: string | null | undefined;
    thinkingLevel: string | null | undefined;
  }> = [];
  const runner: RoleCallRunner = async (input) => {
    calls.push({
      role: input.role,
      roleId: input.roleId,
      chatId: input.chatId,
      prompt: input.prompt,
      sessionId: input.sessionId,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
    });
    return { text: answer, sessionId: "pi-session-stub" };
  };
  return { runner, calls };
}

const toolOf = (context: any, runner: RoleCallRunner) =>
  createRoleCallTool(context, runner);

describe("вызов роли как вызванной роли: права", () => {
  it("describes orchestration in a separate child thread and rejects ambiguous destinations",async()=>{
    const tool=toolOf(callerContext(),stubRunner().runner);
    expect(tool.description).toContain("дочернем треде");
    expect(tool.parameters.properties).toHaveProperty("external");
    await expect(tool.execute("ambiguous",{role:"researcher",external:{hostId:"fixture"},question:"One destination"})).rejects.toThrow("ровно");
  });

  it("инструмент есть в каталоге у всех ролей — набор один (владелец 07.11.2026)", () => {
    const has = (role: string) =>
      buildRoleToolCatalog({ role, mode: "work", runId: `matrix-${role}`, chatId: CHAT_ID }).operations.some(
        (tool) => tool.name === ROLE_CALL_TOOL,
      );
    // Цепочку роль → роль → роль по-прежнему режет isRoleCallRun, а не список ролей.
    for (const role of ["secretary", "code_orchestrator", "researcher", "builder", "analyst", "critic_verifier"]) expect(has(role)).toBe(true);
  });

  it("инструмент подключён к сессии нативно (без загрузчика по требованию)", () => {
    const catalog = buildRoleToolCatalog({
      role: "secretary",
      mode: "work",
      runId: "matrix-active",
      chatId: CHAT_ID,
    });
    expect(catalog.activeNames).toContain(ROLE_CALL_TOOL);
    expect(catalog.registeredNames).toContain(ROLE_CALL_TOOL);
  });
});

describe("вызов роли как вызванной роли: аргументы", () => {
  it("неизвестная роль — понятная ошибка, ход роли не запускается", async () => {
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    await expect(
      tool.execute("call-1", { role: "нет_такой_роли", question: "Что делать?" }),
    ).rejects.toThrow(/НЕИЗВЕСТНАЯ РОЛЬ/);
    expect(calls).toHaveLength(0);
  });

  it("пустой вопрос — понятная ошибка", async () => {
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    await expect(tool.execute("call-2", { role: "researcher", question: "   " })).rejects.toThrow(
      /ПУСТОЙ ВОПРОС/,
    );
    expect(calls).toHaveLength(0);
  });

  it("вызвать самого себя нельзя", async () => {
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    await expect(
      tool.execute("call-3", { role: "secretary", question: "Совет самому себе?" }),
    ).rejects.toThrow(/ВЫЗВАТЬ САМОЙ СЕБЯ НЕЛЬЗЯ/);
    expect(calls).toHaveLength(0);
  });

  it("вызов возвращается сразу, ответ приходит позже (фоновый режим)", async () => {
    const { runner, calls } = stubRunner("Считаю: 12 строк, 3 файла.");
    const tool = toolOf(callerContext(), runner);
    const result: any = await tool.execute("call-4", { role: "researcher", question: "Сколько строк?" });
    // Вызов НЕ ждёт хода роли: возвращает «запущен» и question_id.
    expect(result.content[0].text).toMatch(/запущен в фоне/i);
    expect(result.details.started).toBe(true);
    expect(result.details.question_id).toMatch(/^subagent:/);
    await pendingRoleCallRuns();
    expect(calls).toHaveLength(1);
    expect(calls[0].role).toBe("researcher");
    expect(calls[0].roleId).toBe(RESEARCHER_ID);
    // Канон 02.12.2026: дочерняя сессия — вложение, а не ветка треда.
    expect(calls[0].chatId).not.toBe(CHAT_ID);
    const room = db
      .prepare("SELECT branch_of_chat_id, parent_chat_id, call_role_id FROM chats WHERE id=?")
      .get(calls[0].chatId) as {
        branch_of_chat_id: string | null;
        parent_chat_id: string | null;
        call_role_id: string | null;
      } | undefined;
    expect(room?.parent_chat_id).toBe(CHAT_ID);
    expect(room?.branch_of_chat_id).toBeNull();
    expect(room?.call_role_id).toBe(RESEARCHER_ID);
    expect(result.details.room_chat_id).toBe(calls[0].chatId);
  });

  it("ручной intake не блокирует явный вызов роли", async () => {
    const previous = db
      .prepare("SELECT task_intake_mode FROM users WHERE id=?")
      .get(OWNER_ID) as { task_intake_mode: string };
    db.prepare("UPDATE users SET task_intake_mode='manual' WHERE id=?").run(OWNER_ID);
    try {
      const { runner, calls } = stubRunner("Прямой вызов в manual разрешён.");
      const tool = toolOf(callerContext(), runner);
      const result: any = await tool.execute("call-manual", {
        role: "researcher",
        question: "Подтверди явный вызов в ручном режиме.",
      });
      expect(result.details.started).toBe(true);
      await pendingRoleCallRuns();
      expect(calls).toHaveLength(1);
      expect(calls[0].role).toBe("researcher");
    } finally {
      db.prepare("UPDATE users SET task_intake_mode=? WHERE id=?").run(
        previous.task_intake_mode,
        OWNER_ID,
      );
    }
  });

  it("выжимка приходит в чат вызывающей роли и будит её через очередь", async () => {
    const { runner } = stubRunner("Выжимка: 12 строк, 3 файла.");
    const tool = toolOf(callerContext(), runner);
    await tool.execute("call-wake", { role: "researcher", question: "Сколько строк?" });
    await pendingRoleCallRuns();
    const digestRow = db
      .prepare("SELECT id,from_user_id,message_type,text FROM chat_messages WHERE chat_id=? AND text LIKE 'Ответ вызванной роли%' ORDER BY rowid DESC LIMIT 1")
      .get(CHAT_ID) as { id: string; from_user_id: string; message_type: string | null; text: string } | undefined;
    expect(digestRow).toBeTruthy();
    // Владелец 20.11.2026: выжимка — системная строка, не речь вызывающей роли.
    expect(digestRow).toMatchObject({ from_user_id: "taskflow_system", message_type: "system" });
    expect(digestRow!.text).toContain("12 строк");
    // Очередь: доставка поднимает ход вызывающей роли с этой выжимкой.
    const queued = db
      .prepare("SELECT role_id,status FROM chat_message_queue WHERE message_id=?")
      .get(digestRow!.id) as { role_id: string; status: string } | undefined;
    expect(queued?.role_id).toBe(SECRETARY_ID);
    // Доставка должна УЙТИ из очереди: с delivery_id вместо id строки
    // recoverAgentDelivery молчал, и вызывающая роль не просыпалась
    // (29.10.2026 — этот баг проскочил мимо первых тестов).
    const settled = await waitFor(
      () => {
        const row = db
          .prepare("SELECT status FROM chat_message_queue WHERE message_id=?")
          .get(digestRow!.id) as { status: string } | undefined;
        return row?.status !== "pending" && row?.status !== "picked";
      },
      15000,
    );
    expect(settled).toBe(true);
  });

  it("в комнате вызванной роли лежат вопрос и ответ, карточка ведёт в комнату", async () => {
    const { runner, calls } = stubRunner("Ответ из комнаты.");
    const tool = toolOf(callerContext(), runner);
    const result: any = await tool.execute("call-room", { role: "researcher", question: "Что в комнате?" });
    await pendingRoleCallRuns();
    const roomId = result.details.room_chat_id;
    const rows = db
      .prepare("SELECT from_user_id, text, reply_to_message_id FROM chat_messages WHERE chat_id=? ORDER BY rowid")
      .all(roomId) as Array<{ from_user_id: string; text: string; reply_to_message_id: string | null }>;
    expect(rows.map((r) => r.text)).toEqual(["Что в комнате?", "Ответ из комнаты."]);
    expect(rows[0].from_user_id).toBe(SECRETARY_ID);
    expect(rows[1].from_user_id).toBe(RESEARCHER_ID);
    expect(rows[1].reply_to_message_id).not.toBeNull();
    const members = (db.prepare("SELECT member_id FROM chat_members WHERE chat_id=?").all(roomId) as Array<{ member_id: string }>)
      .map((m) => m.member_id);
    expect(members).toEqual(expect.arrayContaining([SECRETARY_ID, RESEARCHER_ID]));
    const card = db
      .prepare("SELECT steps FROM chat_messages WHERE chat_id=? AND message_type='system' AND json_extract(steps,'$.coordination.question_id')=?")
      .get(CHAT_ID, result.details.question_id) as { steps: string };
    const coordination = JSON.parse(card.steps).coordination;
    expect(coordination.child_chat_id).toBe(roomId);
    // Текст ответа лежит в комнате вызванной роли, карточка — статус (без копии).
    expect(card.answer??"").toBe("");
    const roomAnswer = db
      .prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id=? ORDER BY rowid DESC LIMIT 1")
      .get(roomId, RESEARCHER_ID) as { text: string } | undefined;
    expect(roomAnswer?.text).toBe("Ответ из комнаты.");
  });
});

describe("вызов роли как вызванной роли: вложенные вызовы", () => {
  it("из роли роль звать нельзя", async () => {
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    await expect(
      runAsRoleCall({ requesterRole: "secretary", recipientRole: "researcher" }, () =>
        tool.execute("nested-1", { role: "builder", question: "Ещё глубже?" }),
      ),
    ).rejects.toThrow(/ВЛОЖЕННЫЙ ВЫЗОВ РОЛИ ЗАПРЕЩЁН/);
    expect(calls).toHaveLength(0);
  });

  it("в каталоге вызванной роли инструмента нет — цепочка ролей невозможна", () => {
    const catalog = runAsRoleCall(
      { requesterRole: "secretary", recipientRole: "secretary" },
      () =>
        buildRoleToolCatalog({
          role: "secretary",
          mode: "work",
          runId: "nested-catalog",
          chatId: CHAT_ID,
        }),
    );
    expect(catalog.operations.some((tool) => tool.name === ROLE_CALL_TOOL)).toBe(false);
    expect(isRoleCallRun()).toBe(false);
  });
});

describe("вызов роли как вызванной роли: лимит", () => {
  it("не больше трёх вызовов за ход", async () => {
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    for (let i = 0; i < ROLE_CALL_LIMIT; i++) {
      const result: any = await tool.execute(`limit-${i}`, { role: "researcher", question: `Q${i}` });
      expect(result.content[0].text).toMatch(/запущен в фоне/i);
    }
    expect(calls).toHaveLength(ROLE_CALL_LIMIT);
    await expect(
      tool.execute("limit-over", { role: "researcher", question: "Q4" }),
    ).rejects.toThrow(/ЛИМИТ/);
    expect(calls).toHaveLength(ROLE_CALL_LIMIT);
  });

  it("счётчик обнуляется на новом ходу вызывающей роли", async () => {
    const { runner } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    for (let i = 0; i < ROLE_CALL_LIMIT; i++) {
      await tool.execute(`turn-a-${i}`, { role: "researcher", question: `Q${i}` });
    }
    await expect(
      tool.execute("turn-a-over", { role: "researcher", question: "Q4" }),
    ).rejects.toThrow(/ЛИМИТ/);
    // Новый ход — новый каталог роли: лимит снова полный.
    buildRoleToolCatalog({ role: "secretary", mode: "work", runId: "turn-b", chatId: CHAT_ID });
    const result: any = await tool.execute("turn-b-1", { role: "researcher", question: "Q1" });
    expect(result.content[0].text).toMatch(/запущен в фоне/i);
  });
});

describe("вызов роли как вызванной роли: карточка координации", () => {
  it("карточка в чате вызывающей роли закрывается ответом вызванной роли", async () => {
    const { runner } = stubRunner("Ответ вызванной роли: всё в порядке.");
    const tool = toolOf(callerContext(), runner);
    await tool.execute("card-1", { role: "researcher", question: "Всё в порядке?" });
    await pendingRoleCallRuns();
    const row = db
      .prepare(
        "SELECT steps FROM chat_messages WHERE chat_id=? AND message_type='system' AND json_valid(steps) AND json_extract(steps,'$.coordination.question_id') LIKE 'subagent:%' ORDER BY rowid DESC LIMIT 1",
      )
      .get(CHAT_ID) as { steps: string } | undefined;
    expect(row).toBeTruthy();
    const coordination = JSON.parse(row!.steps).coordination;
    expect(coordination.recipient_id).toBe(RESEARCHER_ID);
    expect(coordination.terminal).toBe(true);
    expect(coordination.status).toBe("answered");
    // Карточка — статус обращения, текст ответа живёт в нитке один раз
    // (владелец 29.10.2026: дублирование «карточка + сообщение»).
    expect(coordination.answer??"").toBe("");
    expect(coordination.activity).toBe("Ответ получен");
    const digest = db
      .prepare("SELECT text FROM chat_messages WHERE chat_id=? AND text LIKE 'Ответ вызванной роли%' ORDER BY rowid DESC LIMIT 1")
      .get(CHAT_ID) as { text: string } | undefined;
    expect(digest?.text).toContain("Ответ вызванной роли");
  });
});

describe("вызов роли как вызванной роли: выжимка", () => {
  it("роли ставится задача собрать данные и вернуть выжимку (владелец 29.10.2026)", async () => {
    // Вызванная роль одноразовый: он сам набирает контекст, сжимает его в выжимку
    // и исчезает. Вызывающая роль первичные источники не перебирает.
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    await tool.execute("call-1", { role: "researcher", question: "Что в последних правках по хранилищу?" });
    await pendingRoleCallRuns();
    const prompt = calls[0].prompt;
    expect(prompt).toContain("Собери нужные данные сам");
    expect(prompt).toMatch(/выжимк/i);
    expect(prompt).not.toMatch(/Ответь по делу/);
  });
});

describe("вызов роли как вызванной роли: фоновый режим", () => {
  it("ход вызванной роли не занимает ход вызывающей роли", async () => {
    // Раннер висит — вызов всё равно возвращается сразу.
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const runner: RoleCallRunner = async (input) => {
      calls.push(input.prompt);
      return { text: await gate, sessionId: "pi-session-stub" };
    };
    const tool = toolOf(callerContext(), runner);
    const started = Date.now();
    const result: any = await tool.execute("bg-1", { role: "researcher", question: "Долгий вопрос" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.details.started).toBe(true);
    expect(calls).toHaveLength(1);
    release("Готово.");
    await pendingRoleCallRuns();
  });

  it("комната вызова роли закрывается, когда выжимка ушла в главную сессию", async () => {
    const { runner } = stubRunner("Ответ: всё в порядке.");
    const tool = toolOf(callerContext(), runner);
    const result: any = await tool.execute("bg-close", { role: "researcher", question: "Всё в порядке?" });
    await pendingRoleCallRuns();
    const room = db
      .prepare("SELECT call_state, closed_at, archived_at FROM chats WHERE id=?")
      .get(result.details.room_chat_id) as { call_state: string | null; closed_at: string | null; archived_at: string | null } | undefined;
    expect(room?.call_state).toBe("finished");
    // Владелец 20.11.2026: одноразовая сессия исчезает после отчёта родителю.
    expect(room?.archived_at).toBeTruthy();
    expect(room?.closed_at).toBeTruthy();
  });
});

describe("вызов роли как вызванной роли: корректировка на ходу", () => {
  it("уточнение прерывает ход, роль продолжает с новым заданием", async () => {
    // Первый ход висит до уточнения; второй — отвечает сразу.
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const prompts: string[] = [];
    let call = 0;
    const sessionIds: Array<string | null | undefined> = [];
    const runner: RoleCallRunner = async (input) => {
      prompts.push(input.prompt);
      sessionIds.push(input.sessionId);
      call += 1;
      if (call === 1) return { text: await gate, sessionId: "pi-session-stub" };
      return { text: "Работа сделана с учётом правки.", sessionId: "pi-session-stub" };
    };
    const tool = toolOf(callerContext(), runner);
    const result: any = await tool.execute("steer-1", { role: "researcher", question: "Разберись" });
    const questionId = result.details.question_id;
    const roomId = result.details.room_chat_id;
    expect(prompts).toHaveLength(1);

    // Уточнение: головной агент докидывает правку работающей роли.
    const steer = createRoleCallSteerTool(callerContext());
    const steered: any = await steer.execute("steer-2", {
      question_id: questionId,
      text: "Уточнение: бери только последние 10 коммитов.",
    });
    expect(steered.details.applied).toBe(true);
    expect(steered.details.room_chat_id).toBe(roomId);

    // Уточнение видно в переписке комнаты.
    const inRoom = db
      .prepare("SELECT text FROM chat_messages WHERE chat_id=? AND text LIKE 'Уточнение от вызывающей роли%'")
      .get(roomId) as { text: string } | undefined;
    expect(inRoom?.text).toContain("последние 10 коммитов");

    // Прерванный ход завершается — роль перезапускается с правкой.
    release("Прервано.");
    await pendingRoleCallRuns();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("последние 10 коммитов");
    // Наработка сохраняется: второй ход ПРОДОЛЖАЕТ ту же сессию Pi, а не
    // начинает заново (startChatRun открывает файл сессии по sessionId).
    expect(sessionIds[0] ?? undefined).toBeUndefined();
    expect(sessionIds[1]).toBe("pi-session-stub");

    // Карточка закрыта итоговым ответом.
    const card = db
      .prepare(
        "SELECT steps FROM chat_messages WHERE chat_id=? AND message_type='system' AND json_valid(steps) AND json_extract(steps,'$.coordination.question_id')=?",
      )
      .get(CHAT_ID, questionId) as { steps: string } | undefined;
    const coordination = JSON.parse(card!.steps).coordination;
    expect(coordination.terminal).toBe(true);
    // Текст ответа в карточку не копируется: он лежит в нитке (выжимка),
    // карточка — статус обращения (владелец 29.10.2026, дублирование).
    expect(coordination.answer??"").toBe("");
    expect(coordination.activity).toBe("Ответ получен");
  });

  it.each([
    { name:"продолжает после подтверждения", first:"Да, принял, продолжаю.", final:"Проверены последние десять коммитов: ошибка в загрузке отчёта.", turns:3, state:"finished" },
    { name:"не выдаёт повторное подтверждение за успех", first:"Принял, продолжаю.", final:"Да, всё, продолжаю.", turns:3, state:"failed" },
    { name:"не повторяет короткий фактический ответ", first:"Ошибка в загрузчике.", final:"Ошибка в загрузчике.", turns:2, state:"finished" },
  ])("уточнённая работа не закрывает комнату на подтверждении: $name", async ({first, final, turns, state}) => {
    let interrupt!: () => void;
    const pending = new Promise<never>((_, reject) => {
      interrupt = () => reject(new Error("Прервано для уточнения"));
    });
    const calls: Parameters<RoleCallRunner>[0][] = [];
    let stateDuringRetry: unknown;
    const runner: RoleCallRunner = async (input) => {
      calls.push(input);
      if (calls.length === 1) {
        db.prepare("INSERT INTO chat_sessions(chat_id,role_id,pi_session_id,generation) VALUES(?,?,?,0)")
          .run(input.chatId, input.roleId, "session-before-interrupt");
        return pending;
      }
      if (calls.length === 2) return { text: first, sessionId: "session-before-interrupt" };
      stateDuringRetry = db.prepare("SELECT call_state FROM chats WHERE id=?").get(input.chatId);
      return { text: final, sessionId: "session-before-interrupt" };
    };
    const call: any = await toolOf(callerContext(), runner).execute("follow-call", {
      role: "researcher", question: "Найди причину ошибки загрузки отчёта.",
    });
    const steer: any = await createRoleCallSteerTool(callerContext()).execute("follow-steer", {
      question_id: call.details.question_id, text: "Проверь последние десять коммитов.",
    });
    expect(steer.details.applied).toBe(true);
    interrupt();
    await pendingRoleCallRuns();
    expect(calls).toHaveLength(turns);
    expect(new Set(calls.map(c => c.chatId)).size).toBe(1);
    expect(calls.slice(1).every(c => c.sessionId === "session-before-interrupt")).toBe(true);
    for (const {prompt} of calls.slice(1)) {
      expect(prompt).toContain("Найди причину ошибки загрузки отчёта.");
      expect(prompt).toContain("Проверь последние десять коммитов.");
    }
    if (turns === 3) expect(stateDuringRetry).toEqual({call_state:"open"});
    const room = db.prepare("SELECT call_state FROM chats WHERE id=?").get(call.details.room_chat_id);
    expect(room).toEqual({call_state:state});
    const messages = db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id=?")
      .all(call.details.room_chat_id, RESEARCHER_ID);
    expect(messages).toEqual([{text:state === "finished" ? final : "Ход роли не состоялся: Роль повторно подтвердила уточнение, но не вернула результат"}]);
  });

  it("лимит уточнений ограничен", async () => {
    const prompts: string[] = [];
    const runner: RoleCallRunner = async (input) => {
      prompts.push(input.prompt);
      return { text: "", sessionId: "pi-session-stub" };
    };
    const tool = toolOf(callerContext(), runner);
    const result: any = await tool.execute("steer-limit", { role: "researcher", question: "Вопрос" });
    const steer = createRoleCallSteerTool(callerContext());
    for (let i = 0; i < ROLE_CALL_STEER_LIMIT + 2; i++) {
      await steer.execute(`steer-limit-${i}`, { question_id: result.details.question_id, text: `Правка ${i}` });
    }
    await pendingRoleCallRuns();
    // Первый ход + не больше ROLE_CALL_STEER_LIMIT перезапусков.
    expect(prompts.length).toBeLessThanOrEqual(ROLE_CALL_STEER_LIMIT + 1);
  });

  it("инструмент уточнения есть у всех ролей — набор один (владелец 07.11.2026)", () => {
    const has = (role: string) =>
      buildRoleToolCatalog({ role, mode: "work", runId: `steer-matrix-${role}`, chatId: CHAT_ID }).operations.some(
        (tool) => tool.name === ROLE_CALL_STEER_TOOL,
      );
    for (const role of ["secretary", "code_orchestrator", "researcher", "builder"]) expect(has(role)).toBe(true);
  });

  it("в каталоге вызванной роли инструмента уточнения нет", () => {
    const catalog = runAsRoleCall(
      { requesterRole: "secretary", recipientRole: "secretary" },
      () =>
        buildRoleToolCatalog({
          role: "secretary",
          mode: "work",
          runId: "steer-nested-catalog",
          chatId: CHAT_ID,
        }),
    );
    expect(catalog.operations.some((tool) => tool.name === ROLE_CALL_STEER_TOOL)).toBe(false);
  });
});

describe("новая независимая сессия на каждый вызов",()=>{
 it("два вызова одной роли стартуют до завершения первого и не используют чат отправителя",async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(r=>release=r);
  const calls:string[]=[];
  const runner:RoleCallRunner=async input=>{calls.push(input.chatId);await gate;return {text:"Результат",sessionId:null};};
  const tool=toolOf(callerContext(),runner);
  try {
   await tool.execute("parallel-1",{role:"researcher",question:"Первое поручение"});
   await tool.execute("parallel-2",{role:"researcher",question:"Второе поручение"});
   expect(await waitFor(()=>calls.length===2,1000)).toBe(true);
   expect(new Set(calls).size).toBe(2);
   expect(calls).not.toContain(CHAT_ID);
  } finally {release();await pendingRoleCallRuns();}
 });
});

describe("модель и уровень на вызов", () => {
  const catalog: any = [
    { id: "gemini-3.5-flash-lite", provider: "modelgo", thinkingLevels: ["low", "medium"] },
    { id: "deepseek-v4.1-flash", provider: "custom" },
  ];

  it("неизвестная модель — отказ с кодом, без тихой подмены", () => {
    expect(callModelIssue(catalog, "modelgo/нет-такой", null)).toMatch(/^MODEL_UNAVAILABLE/);
    expect(callModelIssue(catalog, "нет-такой", null)).toMatch(/^MODEL_UNAVAILABLE/);
  });

  it("уровень, которого нет у модели — отказ с кодом", () => {
    expect(callModelIssue(catalog, "modelgo/gemini-3.5-flash-lite", "high")).toMatch(/^EFFORT_UNSUPPORTED/);
    expect(callModelIssue(catalog, "deepseek-v4.1-flash", "low")).toMatch(/^EFFORT_UNSUPPORTED/);
  });

  it("известная модель и её уровень — пропускаем; без модели — как раньше", () => {
    expect(callModelIssue(catalog, "modelgo/gemini-3.5-flash-lite", "low")).toBeNull();
    expect(callModelIssue(catalog, "", "low")).toBeNull();
    expect(callModelIssue(catalog, null, null)).toBeNull();
  });

  it("модель и уровень вызова доезжают до хода вызванной роли", async () => {
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    await tool.execute("call-model", {
      role: "researcher",
      question: "Проверь модель и уровень",
      model: "modelgo/gemini-3.5-flash-lite",
      thinkingLevel: "low",
    });
    await pendingRoleCallRuns();
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe("modelgo/gemini-3.5-flash-lite");
    expect(calls[0].thinkingLevel).toBe("low");
  });

  it("без модели вызов идёт на модели роли, как раньше", async () => {
    const { runner, calls } = stubRunner();
    const tool = toolOf(callerContext(), runner);
    await tool.execute("call-model-default", { role: "researcher", question: "Без модели" });
    await pendingRoleCallRuns();
    expect(calls[0].model).toBeUndefined();
    expect(calls[0].thinkingLevel).toBeUndefined();
  });
});


describe("доказательства результата дочерней сессии", () => {
  it("передаёт ошибки именно этого child, а не только уверенный текст роли", async () => {
    const runner: RoleCallRunner = async input => {
      db.prepare("INSERT INTO role_tool_audit(id,role,scope,item_id,action,tool,operation,outcome,error_message) VALUES(?, 'researcher','chat',?,'invoke','taskflow_doc_write','taskflow_doc_write','error',?)")
        .run("failed-write-evidence",input.chatId,"Проект global не найден");
      return {text:"Полный отчёт сохранён",sessionId:"evidence-session"};
    };
    const result:any=await toolOf(callerContext(),runner).execute("evidence-call",{role:"researcher",question:"Исследуй лендинги"});
    await pendingRoleCallRuns();
    const digest=db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND text LIKE 'Ответ вызванной роли%' ORDER BY rowid DESC LIMIT 1").get(CHAT_ID) as {text:string};
    expect(digest.text).toContain(result.details.room_chat_id);
    expect(digest.text).toContain('"document_write_status":"failed"');
    expect(digest.text).toContain("Проект global не найден");
    expect(digest.text).toContain('"documents":[]');
    expect(result.content[0].text).toContain(result.details.room_chat_id);
    expect(result.content[0].text).toContain("taskflow_chat_read");
  });

  it("исключение раннера оставляет failed в реестре runs", async () => {
    const runner: RoleCallRunner=async()=>{throw new Error("provider failed evidence")};
    const result:any=await toolOf(callerContext(),runner).execute("failed-registry",{role:"researcher",question:"Проверка сбоя"});
    await pendingRoleCallRuns();
    const run=db.prepare("SELECT status,stop_reason FROM runs WHERE kind='subagent' AND chat_id=? ORDER BY rowid DESC LIMIT 1").get(result.details.room_chat_id);
    expect(run).toMatchObject({status:"failed",stop_reason:"provider failed evidence"});
  });

  it("пустой ответ не превращается в успешный запуск", async () => {
    const {runner}=stubRunner("  ");
    const result:any=await toolOf(callerContext(),runner).execute("empty-evidence",{role:"researcher",question:"Пустой ответ"});
    await pendingRoleCallRuns();
    expect(db.prepare("SELECT status FROM runs WHERE kind='subagent' AND chat_id=?").get(result.details.room_chat_id)).toMatchObject({status:"failed"});
  });
});

  it("сохраняет полный ответ в child, обрезает только доставку родителю", async () => {
    const answer="Подробный материал. ".repeat(1500)+"END-OF-FULL-REPORT";
    const {runner}=stubRunner(answer);
    const result:any=await toolOf(callerContext(),runner).execute("full-report",{role:"researcher",question:"Полный материал"});
    await pendingRoleCallRuns();
    const child=db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id=? ORDER BY rowid DESC LIMIT 1").get(result.details.room_chat_id,RESEARCHER_ID) as {text:string};
    expect(child.text).toBe(answer);
  });


describe("квитанции документа относятся к конкретному child",()=>{
 const put=(chat:string,id:string,payload:any,state="succeeded")=>db.prepare("INSERT INTO role_tool_requests(actor,id,scope,hash,operation,state,instance,result) VALUES(?,?,?,'hash','taskflow_doc_write',?,'test',?)").run(RESEARCHER_ID,id,JSON.stringify({chatId:chat}),state,JSON.stringify(payload));
 const result=(id:string)=>({content:[{type:"text",text:JSON.stringify({id,material:{ref:`note://${id}`}})}]});
 it("подтверждает native документ, исключает чужую, failed и отсутствующую заметку",()=>{
  db.prepare("INSERT INTO user_notes(id,title) VALUES('native-evidence-note','Лендинги')").run();
  put("evidence-own","native-own",result("native-evidence-note"));
  put("evidence-other","native-other",result("native-evidence-note"));
  put("evidence-own","native-missing",result("missing-evidence-note"));
  put("evidence-own","native-failed",result("failed-evidence-note"),"unknown_outcome");
  const evidence=readRoleCallEvidence("evidence-own","researcher");
  expect(evidence.document_write_status).toBe("saved");
  expect(evidence.documents).toEqual([{id:"native-evidence-note",title:"Лендинги",ref:"note://native-evidence-note"}]);
  expect(readRoleCallEvidence("unrelated-evidence","researcher").documents).toEqual([]);
 });
 it("подтверждает universal квитанцию и учитывает repaired операцию",()=>{
  db.prepare("INSERT INTO user_notes(id,title) VALUES('universal-evidence-note','Сравнение сайтов')").run();
  put("evidence-universal","universal-own",{content:[{type:"text",text:JSON.stringify({ok:true,data:{state:"succeeded",content:result("universal-evidence-note").content}})}]});
  db.prepare("INSERT INTO role_tool_audit(id,role,scope,item_id,action,tool,operation,outcome) VALUES('universal-evidence-audit','researcher','chat','evidence-universal','invoke','taskflow','taskflow_doc_write','repaired')").run();
  const evidence=readRoleCallEvidence("evidence-universal","researcher");
  expect(evidence.document_write_status).toBe("saved");
  expect(evidence.tools.taskflow_doc_write).toEqual({ok:1,error:0});
  expect(evidence.documents.map(d=>d.id)).toEqual(["universal-evidence-note"]);
 });
});

 it("ошибка universal doc_write видна как ошибка операции, а не общего шлюза",()=>{
  db.prepare("INSERT INTO role_tool_audit(id,role,scope,item_id,action,tool,operation,outcome,error_message) VALUES('universal-failed-evidence','researcher','chat','universal-failed-child','invoke','taskflow','taskflow_doc_write','error','unknown outcome')").run();
  const evidence=readRoleCallEvidence("universal-failed-child","researcher");
  expect(evidence.document_write_status).toBe("failed");
  expect(evidence.errors).toEqual([{tool:"taskflow_doc_write",error:"unknown outcome"}]);
 });

 it("сбой чтения evidence не теряет текст и доставку родителю",async()=>{
  const prepare=db.prepare.bind(db);
  const spy=vi.spyOn(db,"prepare").mockImplementation(((sql:string)=>{
   if(sql.includes("SELECT COALESCE(operation,tool) AS tool"))throw new Error("audit unavailable");
   return prepare(sql);
  }) as any);
  try{
   const {runner}=stubRunner("Материал сохранён в дочерней переписке");
   await toolOf(callerContext(),runner).execute("evidence-unavailable",{role:"researcher",question:"Сбой журнала"});
   await pendingRoleCallRuns();
   const digest=db.prepare("SELECT id,text FROM chat_messages WHERE chat_id=? AND text LIKE 'Ответ вызванной роли%' ORDER BY rowid DESC LIMIT 1").get(CHAT_ID) as {id:string;text:string};
   expect(digest.text).toContain("Материал сохранён в дочерней переписке");
   expect(digest.text).toContain('"document_write_status":"unavailable"');
   expect(db.prepare("SELECT 1 FROM chat_message_queue WHERE message_id=?").get(digest.id)).toBeTruthy();
  }finally{spy.mockRestore();}
 });
