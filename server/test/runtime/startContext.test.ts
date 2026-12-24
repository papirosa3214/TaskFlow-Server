// Замер стартового контекста хода (владелец 19.11.2026): правила + задание +
// схемы активных инструментов должны укладываться в 16 000 токенов.
//
// Тест держит потолок карточного хода. Числа здесь не «примерно»: если
// системная инструкция или набор схем выросли, тест падает с явным перебором.
import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../../src/db.js";
import { runMigrations } from "../../src/migrations.js";
import { seedRoleAccounts } from "../helpers/seedOwner.js";
import { estimateTokens, cardStarterContext, cardTaskText, chatStarterContext, CHAT_STARTER_TOKEN_TARGET, STARTER_CONTEXT_TOKEN_LIMIT } from "../../src/runtime/startContext.js";
import fs from "node:fs";
import { roleHome } from "../../src/runtime/roleHome.js";

const TASK_ID = "t-starter-context";
const PLAN_ID = "p-starter-context";
const SLOT_STEPS: Array<[string, string]> = [
  ["architect", "Архитектор"],
  ["builder", "Строитель"],
  ["critic_verifier", "Критик-проверяющий"],
];

beforeAll(() => {
  migrate();
  runMigrations();
  seedRoleAccounts(db);
  const role = (key: string) => (db.prepare("SELECT id FROM users WHERE role_key = ?").get(key) as { id: string } | undefined)?.id ?? "u1";
  db.prepare("INSERT OR REPLACE INTO tasks (id, title, description, priority, due_date, status, agent_state) VALUES (?,?,?,?,?,?,?)").run(
    TASK_ID,
    "Потолок стартового контекста 16000",
    "Роль получает правила, задание и схемы инструментов — и всё это должно уложиться в 16 000 токенов.\n".repeat(12),
    2,
    "2026-11-30",
    "active",
    "in_progress",
  );
  db.prepare("INSERT OR REPLACE INTO task_collaboration_plans (id, task_id, revision, status, profile, created_by, approved_by) VALUES (?,?,?,?,?,?,?)").run(
    PLAN_ID,
    TASK_ID,
    1,
    "approved",
    "delivery",
    role("code_orchestrator"),
    role("code_orchestrator"),
  );
  for (const [index, [key, label]] of SLOT_STEPS.entries()) {
    const slot = `${TASK_ID}:${index}`;
    db.prepare("INSERT OR REPLACE INTO task_collaboration_plan_nodes (id, plan_id, slot_key, role_key, expected_result, instructions) VALUES (?,?,?,?,?,?)").run(
      `n-${slot}`,
      PLAN_ID,
      slot,
      key,
      `Итог этапа «${label}» описан и подтверждён`,
      `Инструкция этапа «${label}»: делай свою часть и сдавай с подтверждением.`,
    );
    db.prepare("INSERT OR REPLACE INTO subtasks (id, task_id, title, position, collaboration_plan_id, plan_node_key, done, agent_state, result) VALUES (?,?,?,?,?,?,?,?,?)").run(
      `s-${slot}`,
      TASK_ID,
      label,
      index,
      PLAN_ID,
      slot,
      index === 0 ? 1 : 0,
      index === 0 ? null : "pending",
      index === 0 ? "Этап архитектора завершён: контракт API и схема данных описаны в заметке." : null,
    );
  }
  for (const [index, text] of ["Первое сообщение по карточке.", "Второе: уточнение по срокам.", "Третье: вопрос владельцу."].entries()) {
    db.prepare("INSERT INTO comments (id, task_id, user_id, text, created_at) VALUES (?,?,?,?,?)").run(`c-${TASK_ID}-${index}`, TASK_ID, role("builder"), text, `2026-11-1${index}T10:00:00Z`);
  }
});

describe("потолок стартового контекста карточного хода", () => {
  for (const role of ["builder", "critic_verifier"]) {
    it(`${role}: правила + карточка + схемы активных инструментов ≤ ${STARTER_CONTEXT_TOKEN_LIMIT}`, async () => {
      const context = await cardStarterContext({ role, taskId: TASK_ID, subtaskId: `s-${TASK_ID}:1`, mode: "work" });
      const sizes = context.parts.map((part) => `${part.name}=${part.text.length}`).join(", ");
      expect(context.over, `${role}: ${context.tokens} токенов (${context.chars} символов) при потолке ${STARTER_CONTEXT_TOKEN_LIMIT}; ${sizes}`).toBe(false);
    });
  }

  it("оценка консервативная: кириллица дороже латиницы", () => {
    expect(estimateTokens("карточка роли")).toBeGreaterThan(estimateTokens("card role".slice(0, 15)));
  });
});

describe("карточка как задание: ровно карточка", () => {
  it("несёт название, описание, этап и комментарии", () => {
    const text = cardTaskText(TASK_ID, "builder", `s-${TASK_ID}:1`);
    expect(text).toContain("Потолок стартового контекста 16000");
    expect(text).toContain("Твой этап: Строитель");
    expect(text).toContain("Готов, когда: Итог этапа «Строитель» описан и подтверждён");
    expect(text).toContain("Первое сообщение по карточке.");
  });

  it("без чужих источников: базы знаний, памяти, команды и чата", () => {
    const text = cardTaskText(TASK_ID, "builder", `s-${TASK_ID}:1`);
    for (const forbidden of ["knowledge:", "kb_query.py", "Состав команды", "Память этой роли", "taskflow_kb_search", "Переписка"]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe("чатовый ход измеряется тем же счётчиком", () => {
  it("первое сообщение чата собирается и измеряется", async () => {
    // Чат-комнату не заводим: сборка инструкции от строки чата не зависит,
    // а создавать чаты тестом — чужая область.
    const chatId = "chat-starter-measure";
    const context = await chatStarterContext({ role: "builder", chatId, cwd: process.cwd(), message: "Собери короткий отчёт по вчерашним правкам." });
    expect(context.kind).toBe("chat");
    expect(context.chars).toBeGreaterThan(0);
  });

  it("замер чата учитывает личный AGENTS.md целиком без повторного блока папки", async () => {
    // Канон 20.11.2026: модель получает файлы SYSTEM.md и AGENTS.md.
    // Динамический roleHomeInstruction меняется после создания скриптов;
    // он не должен подменять фактическую личную инструкцию роли.
    for (const role of ["secretary", "researcher"]) {
      const context = await chatStarterContext({ role, chatId: "chat-starter-measure", cwd: process.cwd() });
      const instructions = context.parts.find((part) => part.name === "instructions")?.text ?? "";
      const agents = fs.readFileSync(roleHome(role).agents, "utf8").trim();
      expect(agents, role).toContain(`Постоянная папка роли ${role}:`);
      expect(instructions, role).toContain(agents);
      expect(instructions.split(agents), role).toHaveLength(2);
    }
  });

  it("чат укладывается в тот же потолок: builder", async () => {
    const context = await chatStarterContext({ role: "builder", chatId: "chat-starter-measure", cwd: process.cwd() });
    console.log(`чат builder: ${context.tokens} токенов (${context.chars} символов)`);
    expect(context.over, "чат builder").toBe(false);
    expect(context.tokens).toBeLessThanOrEqual(STARTER_CONTEXT_TOKEN_LIMIT);
  });

  it("Помощник в чате укладывается в цель с запасом, а не только в потолок (владелец 19.11.2026)", async () => {
    // Владелец 19.11.2026: стартовый контекст Помощника — 16 334 токена при
    // потолке 16 000. Лишнее убрано; цель — 15 000 с запасом, потолок прежний.
    // Замер учитывает весь фактический файл личной инструкции роли.
    for (const role of ["secretary", "researcher"]) {
      const context = await chatStarterContext({ role, chatId: "chat-starter-measure", cwd: process.cwd() });
      console.log(`чат ${role}: ${context.tokens} токенов (${context.chars} символов)`);
      expect(context.parts.find((part) => part.name === "instructions")?.text ?? "").toContain(fs.readFileSync(roleHome(role).agents, "utf8").trim());
    }
    const secretary = await chatStarterContext({ role: "secretary", chatId: "chat-starter-measure", cwd: process.cwd() });
    expect(secretary.over, `Помощник: ${secretary.tokens} токенов при потолке ${STARTER_CONTEXT_TOKEN_LIMIT}`).toBe(false);
    expect(secretary.tokens, `Помощник: ${secretary.tokens} токенов при цели ${CHAT_STARTER_TOKEN_TARGET}`).toBeLessThanOrEqual(CHAT_STARTER_TOKEN_TARGET);
  });
});
