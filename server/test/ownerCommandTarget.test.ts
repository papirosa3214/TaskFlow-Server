// Кнопка «Запустить» у блока команды в чате: куда именно идёт команда.
//
// До 15.11.2026 маршрут /api/owner-command/run всегда исполнял команду на
// .110 через spawn — машину из блока было не выбрать. Теперь в теле запроса
// есть target: "server" (по умолчанию) или "mac". Для мака маршрут не
// исполняет ничего сам, а отдаёт команду в шлюз хостов (runOperation).
//
// Мокаем шлюз и список машин: живого мака в тесте нет, а проверяем мы
// маршрут — кому он передал команду и что вернул в ответ.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ machine: string; op: string; args: any }>,
  machines: [] as Array<{ id: string; name: string; revoked_at: null | string }>,
  result: { ok: true, exitCode: 0, stdout: "", stderr: "" } as any,
}));

vi.mock("../src/host/gateway.js", () => ({
  runOperation: async (machine: string, op: string, args: any) => {
    state.calls.push({ machine, op, args });
    return state.result;
  },
}));

vi.mock("../src/host/machines.js", async (original) => ({
  ...(await original<any>()),
  listMachines: () => state.machines,
}));

import { buildApp } from "../src/index.js";
import db from "../src/db.js";

let app: FastifyInstance;
let ownerToken = "";
let ownerId = "";

beforeAll(async () => {
  app = await buildApp();
  const reg = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { name: "Owner", email: "owner-ocmd-target@test", password: "password123" },
  });
  ownerToken = reg.json().token;
  ownerId = reg.json().user.id;
  db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(ownerId);
});

afterAll(async () => {
  await app.close();
});

function run(payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/api/owner-command/run",
    headers: { authorization: `Bearer ${ownerToken}` },
    payload,
  });
}

describe("target у кнопки «Запустить»", () => {
  beforeAll(() => {
    state.machines = [{ id: "machine-mac", name: "macbook", revoked_at: null }];
  });

  it("target=mac отдаёт команду в шлюз хостов, а не исполняет на сервере", async () => {
    state.calls = [];
    state.result = { ok: true, exitCode: 0, stdout: "hello from mac\n", stderr: "" };
    const res = await run({ action: "chat.bash", command: "echo hello from mac", confirm: true, target: "mac" });
    expect(res.statusCode).toBe(200);
    expect(res.json().stdout).toBe("hello from mac\n");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].machine).toBe("machine-mac");
    expect(state.calls[0].op).toBe("bash");
    expect(state.calls[0].args.command).toBe("echo hello from mac");
  });

  it("ошибка хоста возвращается как error, а не как успешный запуск", async () => {
    state.calls = [];
    state.result = { ok: false, error: "приложение на маке не найдено" };
    const res = await run({ action: "chat.bash", command: "nope", confirm: true, target: "mac" });
    expect(res.statusCode).toBe(500);
    expect(res.json().outcome).toBe("error");
    expect(res.json().error).toMatch(/не найдено/);
  });

  it("target=server идёт прежним путём: шлюз не участвует", async () => {
    state.calls = [];
    state.result = { ok: true, exitCode: 0, stdout: "", stderr: "" };
    const res = await run({ action: "chat.bash", command: "echo local", confirm: true, target: "server" });
    expect(res.statusCode).toBe(200);
    expect(res.json().stdout.trim()).toBe("local");
    expect(state.calls).toHaveLength(0);
  });

  it("неизвестный target — 400, команда не выполняется", async () => {
    state.calls = [];
    const res = await run({ action: "chat.bash", command: "echo x", confirm: true, target: "телефон" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/server или mac/);
    expect(state.calls).toHaveLength(0);
  });

  it("машин несколько и machine не названа — понятная ошибка", async () => {
    state.machines = [
      { id: "machine-mac", name: "macbook", revoked_at: null },
      { id: "machine-mini", name: "macmini", revoked_at: null },
    ];
    state.calls = [];
    try {
      const res = await run({ action: "chat.bash", command: "echo x", confirm: true, target: "mac" });
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toMatch(/машин несколько/);
      expect(state.calls).toHaveLength(0);
    } finally {
      state.machines = [{ id: "machine-mac", name: "macbook", revoked_at: null }];
    }
  });
});
