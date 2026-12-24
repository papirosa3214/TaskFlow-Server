import { expect, it, vi } from "vitest";
import { Type } from "typebox";
import { createServerToolGateway, gatewayExpandedTokens, hostMentioned, isMissingArgumentError, rankGatewayTools } from "../src/runtime/serverToolGateway.js";

function tool(name: string, description: string, actionRequired = true, execute = vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: "text", text: JSON.stringify({ args }) }] }))) {
  return {
    name,
    description,
    parameters: Type.Object({
      action: actionRequired ? Type.String() : Type.Optional(Type.String()),
      id: Type.Optional(Type.String()),
    }, { additionalProperties: false }),
    execute,
  };
}

it("resolves a natural-language internal request and asks only for that command's schema when arguments are missing", async () => {
  const project = tool("taskflow_project_run", "Операции проекта TaskFlow: сборка, тесты, перезапуск сервисов проекта.");
  const gateway = createServerToolGateway({ targets: [project], authorize: () => true });
  const first: any = await gateway.execute("1", { request: "перезапусти сервер проекта" });
  const missing = JSON.parse(first.content[0].text);
  expect(missing).toMatchObject({
    ok: false,
    status: "needs_arguments",
    resolved: { kind: "internal", tool_name: "taskflow_project_run" },
  });
  expect(missing.resolved.parameters.properties.action).toBeTruthy();
  expect(project.execute).not.toHaveBeenCalled();

  const second: any = await gateway.execute("2", {
    request: "перезапусти сервер проекта",
    arguments: { action: "restart", id: "taskflow-server" },
  });
  expect(project.execute).toHaveBeenCalledWith("2", { action: "restart", id: "taskflow-server" }, undefined, undefined);
  expect(second.details.gateway).toEqual({ kind: "internal", tool: "taskflow_project_run" });
});

it("executes a directly named command and returns schema on invalid arguments", async () => {
  const project = tool("taskflow_project_run", "Операции проекта");
  const gateway = createServerToolGateway({ targets: [project], authorize: () => true });
  const bad: any = await gateway.execute("1", { tool_name: "taskflow_project_run", arguments: { action: 22 } });
  expect(JSON.parse(bad.content[0].text)).toMatchObject({ status: "needs_arguments", resolved: { tool_name: "taskflow_project_run" } });
  expect(project.execute).not.toHaveBeenCalled();
  const ok: any = await gateway.execute("2", { tool_name: "taskflow_project_run", arguments: { action: "list" } });
  expect(JSON.parse(ok.content[0].text)).toEqual({ args: { action: "list" } });
});

it("returns ambiguous choices instead of guessing between two matching commands", async () => {
  const first = tool("taskflow_search_tasks", "Поиск файлов и задач");
  const second = tool("taskflow_search_mail", "Поиск файлов и почты");
  const gateway = createServerToolGateway({ targets: [first, second], authorize: () => true });
  const response: any = await gateway.execute("1", { request: "поиск файлов" });
  const data = JSON.parse(response.content[0].text);
  expect(data.status).toBe("ambiguous");
  expect(data.choices.map((choice: any) => choice.tool_name).sort()).toEqual(["taskflow_search_mail", "taskflow_search_tasks"]);
  expect(first.execute).not.toHaveBeenCalled();
  expect(second.execute).not.toHaveBeenCalled();
});

it("passes an explicitly named external service to the MCP gateway without touching the catalog", async () => {
  const project = tool("taskflow_project_run", "Операции проекта");
  const resolve = vi.fn(async (input: any) => ({ content: [{ type: "text", text: JSON.stringify({ service: input.service, tool: input.tool_name }) }] }));
  const gateway = createServerToolGateway({
    targets: [project],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const response: any = await gateway.execute("1", { request: "gortex найди символ", tool_name: "gortex_search" });
  expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ request: "gortex найди символ", service: "gortex", tool_name: "gortex_search" }));
  expect(JSON.parse(response.content[0].text)).toEqual({ service: "gortex", tool: "gortex_search" });
  expect(project.execute).not.toHaveBeenCalled();
});

it("falls back to the MCP gateway when no internal command matches, and reports known integrations otherwise", async () => {
  const resolve = vi.fn(async () => undefined);
  const gateway = createServerToolGateway({
    targets: [tool("taskflow_status", "Состояние")],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const response: any = await gateway.execute("1", { request: "совсем непонятная бессмыслица zzqq" });
  expect(resolve).toHaveBeenCalled();
  const data = JSON.parse(response.content[0].text);
  expect(data.status).toBe("not_found");
  expect(data.services).toEqual([{ id: "gortex", purpose: "Граф кода Gortex" }]);
});

it("understands Russian intent aliases and returns a schema when a validated command still lacks an argument", async () => {
  const create = tool("taskflow_create_task", "Создать задачу");
  const routine = tool("taskflow_routine_create", "Создать рутину");
  const logs = {
    name: "taskflow_logs",
    description: "Показать логи сервиса",
    parameters: Type.Object({ path: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async () => { throw new Error("Укажи ровно одно: path или unit."); }),
  };
  const gateway = createServerToolGateway({ targets: [create, routine, logs], authorize: () => true });
  const taskResponse: any = await gateway.execute("1", { request: "создай задачу" });
  expect(JSON.parse(taskResponse.content[0].text)).toMatchObject({
    status: "needs_arguments",
    resolved: { tool_name: "taskflow_create_task" },
  });
  const logsResponse: any = await gateway.execute("2", { request: "покажи логи сервиса" });
  expect(JSON.parse(logsResponse.content[0].text)).toMatchObject({
    status: "needs_arguments",
    resolved: { tool_name: "taskflow_logs" },
    error: "Укажи ровно одно: path или unit.",
  });
  expect(create.execute).not.toHaveBeenCalled();
  expect(routine.execute).not.toHaveBeenCalled();
});

it("lists direct tools and operations compactly without dialing external services", async () => {
  const project = tool("taskflow_project_run", "Операции проекта");
  const script = {
    name: "taskflow_script",
    description: "Локальный grep и jq",
    parameters: Type.Object({ operation: Type.String() }, { additionalProperties: false }),
    execute: vi.fn(async () => ({ content: [] })),
  };
  const resolve = vi.fn(async () => { throw new Error("не должен вызываться"); });
  const gateway = createServerToolGateway({
    targets: [project],
    direct: [script],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const response: any = await gateway.execute("list", { list: true });
  const data = JSON.parse(response.content[0].text);
  expect(data.ok).toBe(true);
  expect(data.available.direct).toContain("taskflow_script");
  expect(data.available.tools).toContain("taskflow_project_run");
  expect(data.available.services).toContain("gortex");
  expect(resolve).not.toHaveBeenCalled();
});

it("executes a direct tool by exact name and never falls through to an MCP integration for an unknown taskflow name", async () => {
  const script = {
    name: "taskflow_script",
    description: "Локальный grep и jq",
    parameters: Type.Object({ operation: Type.String(), pattern: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: any) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const resolve = vi.fn(async () => ({ content: [{ type: "text", text: "graft" }] }));
  const gateway = createServerToolGateway({
    targets: [tool("taskflow_project_run", "Операции проекта")],
    direct: [script],
    authorize: () => true,
    external: { services: [{ id: "graft", purpose: "Поиск по графу исходного кода" }], resolve },
  });
  const ok: any = await gateway.execute("1", {
    request: "поиск по файлам роли",
    tool_name: "taskflow_script",
    arguments: { operation: "grep", pattern: "synology" },
  });
  expect(script.execute).toHaveBeenCalledWith("1", { operation: "grep", pattern: "synology" }, undefined, undefined);
  expect(resolve).not.toHaveBeenCalled();
  expect(JSON.parse(ok.content[0].text)).toEqual({ operation: "grep", pattern: "synology" });

  const wrong: any = await gateway.execute("2", {
    request: "поиск по файлам",
    tool_name: "taskflow_script_old",
    arguments: { operation: "grep" },
  });
  expect(resolve).not.toHaveBeenCalled();
  expect(JSON.parse(wrong.content[0].text).status).not.toBe("ok");
});

it("auto-wraps flat arguments into the nested arguments object of host tools", async () => {
  const hostFind = {
    name: "taskflow_host_find",
    description: "Найти файлы на Mac",
    parameters: Type.Object({
      machine: Type.Optional(Type.String()),
      arguments: Type.Object({ pattern: Type.String(), path: Type.Optional(Type.String()) }, { additionalProperties: false }),
    }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const gateway = createServerToolGateway({ targets: [hostFind as any], authorize: () => true });
  const response: any = await gateway.execute("1", {
    request: "найди файлы synology на Mac",
    tool_name: "taskflow_host_find",
    arguments: { pattern: "*synolog*", path: "/Users/taskflow" },
  });
  expect(hostFind.execute).toHaveBeenCalledWith(
    "1",
    { arguments: { pattern: "*synolog*", path: "/Users/taskflow" } },
    undefined,
    undefined,
  );
  expect(JSON.parse(response.content[0].text)).toEqual({ arguments: { pattern: "*synolog*", path: "/Users/taskflow" } });
});

it("respects rankingFilter and keeps host tools reachable by exact name", async () => {
  const local = tool("taskflow_script", "Поиск файлов на .110");
  const host = tool("taskflow_host_find", "Найти файлы на Mac");
  const gateway = createServerToolGateway({
    targets: [local, host as any],
    authorize: () => true,
    rankingFilter: (candidate, request) => !candidate.name.startsWith("taskflow_host") || /mac|мак/i.test(request),
  });
  const localOut: any = await gateway.execute("1", { request: "найди файлы script synology", arguments: { action: "grep" } });
  expect(local.execute).toHaveBeenCalled();
  expect(host.execute).not.toHaveBeenCalled();
  expect(JSON.parse(localOut.content[0].text).status).not.toBe("ok");
  const hostOut: any = await gateway.execute("2", { tool_name: "taskflow_host_find", arguments: { action: "find" } });
  expect(host.execute).toHaveBeenCalled();
  expect(JSON.parse(hostOut.content[0].text)).toEqual({ args: { action: "find" } });
});

it("exact internal tool_name wins over a service duplicated by the model", async () => {
  const script = {
    name: "taskflow_script",
    description: "Локальный grep и jq",
    parameters: Type.Object({ operation: Type.String(), pattern: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: any) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const resolve = vi.fn(async () => ({ content: [{ type: "text", text: "gortex" }] }));
  const gateway = createServerToolGateway({
    targets: [tool("taskflow_project_run", "Операции проекта")],
    direct: [script],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const response: any = await gateway.execute("1", {
    request: "поиск по файлам роли",
    tool_name: "taskflow_script",
    service: "gortex",
    arguments: { operation: "grep", pattern: "synology" },
  });
  expect(script.execute).toHaveBeenCalledWith("1", { operation: "grep", pattern: "synology" }, undefined, undefined);
  expect(resolve).not.toHaveBeenCalled();
  expect(JSON.parse(response.content[0].text)).toEqual({ operation: "grep", pattern: "synology" });
});

it("external not_found does not hide internal ambiguous choices", async () => {
  const first = tool("taskflow_search_tasks", "Поиск файлов и задач");
  const second = tool("taskflow_search_mail", "Поиск файлов и почты");
  const resolve = vi.fn(async () => ({
    content: [{ type: "text", text: JSON.stringify({ ok: false, status: "not_found", error: "Не нашёл подходящую команду в интеграции." }) }],
  }));
  const gateway = createServerToolGateway({
    targets: [first, second],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const response: any = await gateway.execute("1", { request: "поиск файлов" });
  expect(resolve).toHaveBeenCalled();
  const data = JSON.parse(response.content[0].text);
  expect(data.status).toBe("ambiguous");
  expect(data.choices.map((choice: any) => choice.tool_name).sort()).toEqual(["taskflow_search_mail", "taskflow_search_tasks"]);
  expect(first.execute).not.toHaveBeenCalled();
  expect(second.execute).not.toHaveBeenCalled();
});

it("list:true alongside a named command executes instead of listing", async () => {
  const script = {
    name: "taskflow_script",
    description: "Локальный grep и jq",
    parameters: Type.Object({ operation: Type.String(), pattern: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: any) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const gateway = createServerToolGateway({
    targets: [tool("taskflow_project_run", "Операции проекта")],
    direct: [script],
    authorize: () => true,
  });
  const response: any = await gateway.execute("1", {
    list: true,
    tool_name: "taskflow_script",
    arguments: { operation: "grep", pattern: "synology" },
  });
  expect(script.execute).toHaveBeenCalledWith("1", { operation: "grep", pattern: "synology" }, undefined, undefined);
  expect(JSON.parse(response.content[0].text)).toEqual({ operation: "grep", pattern: "synology" });
});

it("named external not_found falls through to internal ambiguous choices", async () => {
  const first = tool("taskflow_search_tasks", "Поиск файлов и задач");
  const second = tool("taskflow_search_mail", "Поиск файлов и почты");
  const resolve = vi.fn(async () => ({
    content: [{ type: "text", text: JSON.stringify({ ok: false, status: "not_found", error: "Не нашёл подходящую команду в интеграции." }) }],
  }));
  const gateway = createServerToolGateway({
    targets: [first, second],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const response: any = await gateway.execute("1", { request: "gortex поиск файлов" });
  expect(resolve).toHaveBeenCalled();
  const data = JSON.parse(response.content[0].text);
  expect(data.status).toBe("ambiguous");
  expect(data.choices.map((choice: any) => choice.tool_name).sort()).toEqual(["taskflow_search_mail", "taskflow_search_tasks"]);
  expect(first.execute).not.toHaveBeenCalled();
  expect(second.execute).not.toHaveBeenCalled();
});

it("merges flat fields into an already nested arguments object when the result validates", async () => {
  const hostFind = {
    name: "taskflow_host_find",
    description: "Найти файлы на Mac",
    parameters: Type.Object({
      machine: Type.Optional(Type.String()),
      arguments: Type.Object({ pattern: Type.String(), path: Type.Optional(Type.String()) }, { additionalProperties: false }),
    }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const gateway = createServerToolGateway({ targets: [hostFind as any], authorize: () => true });
  const response: any = await gateway.execute("1", {
    request: "найди файлы synology на Mac",
    tool_name: "taskflow_host_find",
    arguments: { arguments: { path: "/Users/taskflow" }, pattern: "*synolog*" },
  });
  expect(hostFind.execute).toHaveBeenCalledWith(
    "1",
    { arguments: { pattern: "*synolog*", path: "/Users/taskflow" } },
    undefined,
    undefined,
  );
  expect(JSON.parse(response.content[0].text)).toEqual({ arguments: { pattern: "*synolog*", path: "/Users/taskflow" } });
});

it("список задач — действие с объектом, а не запрос списка возможностей шлюза", async () => {
  const tasks = tool("taskflow_list_tasks", "Список задач");
  const gateway = createServerToolGateway({ targets: [tasks], authorize: () => true });
  const out: any = await gateway.execute("1", { request: "перечисли мои задачи" });
  const data = JSON.parse(out.content[0].text);
  expect(data.available).toBeUndefined();
  expect(data).toMatchObject({ status: "needs_arguments", resolved: { tool_name: "taskflow_list_tasks" } });
  expect(tasks.execute).not.toHaveBeenCalled();

  const cap: any = await gateway.execute("2", { request: "что ты умеешь" });
  const capData = JSON.parse(cap.content[0].text);
  expect(capData.ok).toBe(true);
  expect(capData.available).toBeTruthy();

  const capWithConjunction: any = await gateway.execute("2b", { request: "перечисли все инструменты и операции" });
  expect(JSON.parse(capWithConjunction.content[0].text).available).toBeTruthy();

  const tasks2 = tool("taskflow_list_tasks", "Список задач");
  const gateway2 = createServerToolGateway({ targets: [tasks2], authorize: () => true });
  const withArgs: any = await gateway2.execute("3", { request: "список инструментов", arguments: { action: "x" } });
  expect(JSON.parse(withArgs.content[0].text).available).toBeUndefined();
});

it("плоские поля верхнего уровня собираются в arguments, null отбрасывается, имя без регистра находится", async () => {
  const project = tool("taskflow_project_run", "Операции проекта");
  const gateway = createServerToolGateway({ targets: [project], authorize: () => true });
  expect((gateway.parameters as any).additionalProperties).not.toBe(false);

  await gateway.execute("1", { tool_name: "TASKFLOW_PROJECT_RUN", action: "restart", id: "taskflow-server" });
  expect(project.execute).toHaveBeenCalledWith("1", { action: "restart", id: "taskflow-server" }, undefined, undefined);

  vi.mocked(project.execute).mockClear();
  await gateway.execute("2", { tool_name: "taskflow_project_run", arguments: { action: "restart", id: null } });
  expect(project.execute).toHaveBeenCalledWith("2", { action: "restart" }, undefined, undefined);

  vi.mocked(project.execute).mockClear();
  await gateway.execute("3", { tool_name: "taskflow_project_run", arguments: { action: "restart" }, id: "flat-id" });
  expect(project.execute).toHaveBeenCalledWith("3", { action: "restart", id: "flat-id" }, undefined, undefined);
});

it("слабый единственный кандидат не выполняется, а возвращается как ambiguous", async () => {
  const weak = tool("taskflow_zzqq", "Упоминание редкоесловоздесь внутри текста");
  const gateway = createServerToolGateway({ targets: [weak], authorize: () => true });
  const out: any = await gateway.execute("1", { request: "редкоесловоздесь" });
  const data = JSON.parse(out.content[0].text);
  expect(data.status).toBe("ambiguous");
  expect(data.choices).toHaveLength(1);
  expect(data.choices[0]).toMatchObject({ kind: "internal", tool_name: "taskflow_zzqq" });
  expect(data.choices[0]).toHaveProperty("description");
  expect(data.choices[0]).toHaveProperty("fields");
  expect(weak.execute).not.toHaveBeenCalled();
});

it("уверенный внутренний выбор требует отрыва не меньше двух", async () => {
  const a = tool("taskflow_search_a", "поиск альфа");
  const b = tool("taskflow_search_b", "поиск альф");
  const gateway = createServerToolGateway({ targets: [a, b], authorize: () => true });
  const out: any = await gateway.execute("1", { request: "поиск альфа" });
  const data = JSON.parse(out.content[0].text);
  expect(data.status).toBe("ambiguous");
  expect(a.execute).not.toHaveBeenCalled();
  expect(b.execute).not.toHaveBeenCalled();

  const c = tool("taskflow_search_a", "поиск альфа");
  const d = tool("taskflow_search_b", "другое совсем");
  const gateway2 = createServerToolGateway({ targets: [c, d], authorize: () => true });
  const out2: any = await gateway2.execute("2", { request: "поиск альфа" });
  expect(JSON.parse(out2.content[0].text)).toMatchObject({ status: "needs_arguments", resolved: { tool_name: "taskflow_search_a" } });
});

it("ошибка отсутствующего аргумента с непустыми аргументами становится needs_arguments", async () => {
  const logs = {
    name: "taskflow_logs",
    description: "Показать логи сервиса",
    parameters: Type.Object({ path: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async () => { throw new Error("Укажи ровно одно: path или unit."); }),
  };
  const gateway = createServerToolGateway({ targets: [logs], authorize: () => true });
  const out: any = await gateway.execute("1", { request: "покажи логи сервиса", arguments: { path: "/var/log/x" } });
  expect(JSON.parse(out.content[0].text)).toMatchObject({
    status: "needs_arguments",
    resolved: { tool_name: "taskflow_logs" },
    error: "Укажи ровно одно: path или unit.",
  });

  const invalid = {
    name: "taskflow_logs",
    description: "Показать логи сервиса",
    parameters: Type.Object({ path: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async () => { throw new Error("INVALID_ARGUMENTS: path"); }),
  };
  const gateway2 = createServerToolGateway({ targets: [invalid], authorize: () => true });
  const out2: any = await gateway2.execute("2", { request: "покажи логи сервиса", arguments: { path: "x" } });
  expect(JSON.parse(out2.content[0].text)).toMatchObject({
    status: "needs_arguments",
    resolved: { tool_name: "taskflow_logs" },
    error: "INVALID_ARGUMENTS: path",
  });
});

it("ошибка внешнего шлюза в запасных ветках не убивает внутренний подбор и отмечается в ответе", async () => {
  const first = tool("taskflow_search_tasks", "Поиск файлов и задач");
  const second = tool("taskflow_search_mail", "Поиск файлов и почты");
  const resolve = vi.fn(async () => { throw new Error("Интеграция не ответила вовремя."); });
  const gateway = createServerToolGateway({
    targets: [first, second],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const named: any = await gateway.execute("1", { request: "gortex поиск файлов" });
  const namedData = JSON.parse(named.content[0].text);
  expect(namedData.status).toBe("ambiguous");
  expect(namedData.external_error).toContain("вовремя");
  const generic: any = await gateway.execute("2", { request: "поиск файлов" });
  const genericData = JSON.parse(generic.content[0].text);
  expect(genericData.status).toBe("ambiguous");
  expect(genericData.external_error).toContain("вовремя");
  expect(first.execute).not.toHaveBeenCalled();
  expect(second.execute).not.toHaveBeenCalled();
});

it("два сервиса в одном запросе — сервисный ambiguous сразу, названный сервис резолвится один раз", async () => {
  const first = tool("taskflow_search_tasks", "Поиск файлов и задач");
  const second = tool("taskflow_search_mail", "Поиск файлов и почты");
  const resolve = vi.fn(async () => undefined);
  const gateway = createServerToolGateway({
    targets: [first, second],
    authorize: () => true,
    external: {
      services: [{ id: "gortex", purpose: "Граф кода Gortex" }, { id: "graft", purpose: "Поиск по графу" }],
      resolve,
    },
  });
  const out: any = await gateway.execute("1", { request: "gortex и graft поиск файлов" });
  const data = JSON.parse(out.content[0].text);
  expect(data.status).toBe("ambiguous");
  expect(data.choices.map((choice: any) => choice.service).sort()).toEqual(["gortex", "graft"]);
  expect(data.choices[0]).toMatchObject({ kind: "service" });
  expect(resolve).not.toHaveBeenCalled();

  const resolve2 = vi.fn(async () => ({
    content: [{ type: "text", text: JSON.stringify({ ok: false, status: "not_found" }) }],
    details: { gateway: { status: "not_found" } },
  }));
  const gateway2 = createServerToolGateway({
    targets: [first, second],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve: resolve2 },
  });
  const out2: any = await gateway2.execute("2", { request: "gortex поиск файлов" });
  expect(JSON.parse(out2.content[0].text).status).toBe("ambiguous");
  expect(resolve2).toHaveBeenCalledTimes(1);
});

it("service-only возвращает каталог сервиса, неизвестный service — not_found со списком сервисов", async () => {
  const resolve = vi.fn(async (input: any) => ({
    content: [{ type: "text", text: JSON.stringify({ ok: true, status: "service_commands", service: input.service, choices: [] }) }],
    details: { gateway: { status: "service_commands", service: input.service } },
  }));
  const gateway = createServerToolGateway({
    targets: [tool("taskflow_project_run", "Операции проекта")],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const out: any = await gateway.execute("1", { service: "GORTEX" });
  expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ service: "gortex" }));
  expect(JSON.parse(out.content[0].text).status).toBe("service_commands");

  const unknownOnly: any = await gateway.execute("2", { service: "nope" });
  const unknownData = JSON.parse(unknownOnly.content[0].text);
  expect(unknownData.status).toBe("not_found");
  expect(unknownData.services).toEqual([{ id: "gortex", purpose: "Граф кода Gortex" }]);
  const unknownWithRequest: any = await gateway.execute("3", { service: "nope", request: "найди символ" });
  expect(JSON.parse(unknownWithRequest.content[0].text).status).toBe("not_found");
});

it("близкое имя единственного кандидата возвращает его схему, включая grouped named; rankingFilter уважается и в near", async () => {
  const project = tool("taskflow_project_run", "Операции проекта");
  const host = {
    name: "taskflow_host",
    description: "Машины и команды на них",
    parameters: Type.Object({ machine: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const gateway = createServerToolGateway({ targets: [project], named: [host as any], authorize: () => true });
  const near: any = await gateway.execute("1", { tool_name: "hostt" });
  expect(JSON.parse(near.content[0].text)).toMatchObject({ status: "needs_arguments", resolved: { tool_name: "taskflow_host" } });
  await gateway.execute("2", { tool_name: "Taskflow_Host", arguments: {} });
  expect(host.execute).toHaveBeenCalled();

  const secret = tool("taskflow_secret_thing", "Секретная операция поиска");
  const gateway2 = createServerToolGateway({
    targets: [secret],
    authorize: () => true,
    rankingFilter: (candidate, request) => candidate.name !== "taskflow_secret_thing" || request.includes("open-sesame"),
  });
  const filtered: any = await gateway2.execute("3", { tool_name: "taskflow_secret_thingg" });
  expect(JSON.parse(filtered.content[0].text).status).toBe("not_found");
  expect(secret.execute).not.toHaveBeenCalled();
});

it("внешний not_found определяется по details.gateway.status, а не по тексту результата", async () => {
  const first = tool("taskflow_search_tasks", "Поиск файлов и задач");
  const second = tool("taskflow_search_mail", "Поиск файлов и почты");
  const resolve = vi.fn(async () => ({
    content: [{ type: "text", text: JSON.stringify({ ok: true, status: "ok" }) }],
    details: { gateway: { status: "not_found" } },
  }));
  const gateway = createServerToolGateway({
    targets: [first, second],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const out: any = await gateway.execute("1", { request: "gortex поиск файлов" });
  expect(JSON.parse(out.content[0].text).status).toBe("ambiguous");
  expect(resolve).toHaveBeenCalledTimes(1);
});

it("отрицание не даёт перезапуску выигрывать, а «макет» не открывает host-инструменты", async () => {
  const run = tool("taskflow_project_run", "Операции проекта: перезапуск сервисов проекта");
  const logs = {
    name: "taskflow_logs",
    description: "Показать логи сервиса",
    parameters: Type.Object({ path: Type.String() }, { additionalProperties: false }),
    execute: vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] })),
  };
  const gateway = createServerToolGateway({ targets: [run, logs], authorize: () => true });
  const out: any = await gateway.execute("1", { request: "не перезапусти сервер, а покажи логи" });
  expect(JSON.parse(out.content[0].text)).toMatchObject({ status: "needs_arguments", resolved: { tool_name: "taskflow_logs" } });
  expect(run.execute).not.toHaveBeenCalled();

  const gateway2 = createServerToolGateway({ targets: [run], authorize: () => true });
  const pure: any = await gateway2.execute("2", { request: "не перезапусти сервер" });
  expect(JSON.parse(pure.content[0].text).status).toBe("not_found");
  expect(run.execute).not.toHaveBeenCalled();

  expect(hostMentioned("покажи макет страницы")).toBe(false);
  expect(hostMentioned("файлы на маке")).toBe(true);
  expect(hostMentioned("на компьютере")).toBe(false);
  expect(hostMentioned("ноутбук рядом")).toBe(false);
  expect(hostMentioned("команды на хосте")).toBe(true);
  expect(hostMentioned("хостинг сайта")).toBe(false);
  expect(hostMentioned("собери на macOS")).toBe(true);
});

it("list:true и service-only с аргументами не игнорируются молча", async () => {
  const project = tool("taskflow_project_run", "Операции проекта");
  const resolve = vi.fn(async () => undefined);
  const gateway = createServerToolGateway({
    targets: [project],
    authorize: () => true,
    external: { services: [{ id: "gortex", purpose: "Граф кода Gortex" }], resolve },
  });
  const listed: any = await gateway.execute("1", { list: true, arguments: { action: "x" } });
  const listedData = JSON.parse(listed.content[0].text);
  expect(listedData.status).toBe("needs_request");
  expect(listedData.available).toBeUndefined();
  const serviced: any = await gateway.execute("2", { service: "gortex", arguments: { q: "x" } });
  expect(JSON.parse(serviced.content[0].text).status).toBe("needs_request");
  expect(resolve).not.toHaveBeenCalled();
  expect(project.execute).not.toHaveBeenCalled();
});

it("«не забудь» просит действие, а «не перезапусти» его отменяет", async () => {
  expect(gatewayExpandedTokens("не забудь перезапустить сервер")).toEqual(expect.arrayContaining(["перезапустить", "сервер"]));
  expect(gatewayExpandedTokens("не перезапусти сервер")).toEqual([]);
  const run = tool("taskflow_project_run", "Операции проекта: перезапуск сервисов");
  expect(rankGatewayTools([run], "не забудь перезапустить сервер")).toHaveLength(1);
  expect(rankGatewayTools([run], "не перезапусти сервер")).toHaveLength(0);
});

it("плоское поле list при заданном tool_name не теряется, а list:true остаётся флагом", async () => {
  const reminders = {
    name: "apple_reminders_list",
    description: "Список напоминаний",
    parameters: Type.Object({ list: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const gateway = createServerToolGateway({ targets: [reminders], authorize: () => true });
  await gateway.execute("1", { tool_name: "apple_reminders_list", list: "Семья" });
  expect(reminders.execute).toHaveBeenCalledWith("1", { list: "Семья" }, undefined, undefined);
  const listed: any = await gateway.execute("2", { list: true });
  expect(JSON.parse(listed.content[0].text).available).toBeTruthy();
  expect(reminders.execute).toHaveBeenCalledTimes(1);
});

it("подсказка near-схемы называет найденное имя, а не несуществующее", async () => {
  const project = tool("taskflow_project_run", "Операции проекта");
  const gateway = createServerToolGateway({ targets: [project], authorize: () => true });
  const out: any = await gateway.execute("1", { tool_name: "project_runn" });
  const data = JSON.parse(out.content[0].text);
  expect(data.status).toBe("needs_arguments");
  expect(data.resolved.tool_name).toBe("taskflow_project_run");
  expect(data.hint).toContain("taskflow_project_run");
  expect(data.hint).not.toContain("project_runn");
});

it("isMissingArgumentError узкий: нехватка аргументов да, общий runtime-текст нет", () => {
  expect(isMissingArgumentError("Укажи ровно одно: path или unit.")).toBe(true);
  expect(isMissingArgumentError("path is required", ["path"])).toBe(true);
  expect(isMissingArgumentError("apiKey is required", ["path"])).toBe(false);
  expect(isMissingArgumentError("Провайдер не указан", ["path"])).toBe(false);
  expect(isMissingArgumentError("INVALID_ARGUMENTS: path")).toBe(true);
  expect(isMissingArgumentError("apiKey required for openai")).toBe(false);
  expect(isMissingArgumentError("Требуется уточнение задачи")).toBe(false);
  expect(isMissingArgumentError("Интеграция не ответила вовремя")).toBe(false);
});

it("плоское поле list без tool_name тоже уходит в аргументы команды", async () => {
  const reminders = {
    name: "apple_reminders_list",
    description: "Список напоминаний",
    parameters: Type.Object({ list: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const gateway = createServerToolGateway({ targets: [reminders], authorize: () => true });
  await gateway.execute("1", { request: "покажи напоминания из списка Семья", list: "Семья" });
  expect(reminders.execute).toHaveBeenCalledWith("1", { list: "Семья" }, undefined, undefined);
});

it("сервисный ambiguous не отдаёт пустой tool_name", async () => {
  const resolve = vi.fn(async () => undefined);
  const gateway = createServerToolGateway({
    targets: [tool("taskflow_status", "Состояние")],
    authorize: () => true,
    external: {
      services: [{ id: "gortex", purpose: "Граф кода Gortex" }, { id: "graft", purpose: "Поиск по графу исходного кода" }],
      resolve,
    },
  });
  const out: any = await gateway.execute("1", { request: "gortex graft посмотри символы" });
  const data = JSON.parse(out.content[0].text);
  expect(data.status).toBe("ambiguous");
  for (const choice of data.choices) expect("tool_name" in choice).toBe(false);
  expect(resolve).not.toHaveBeenCalled();
});

it("карточка near-схемы помечает MCP-инструмент как mcp через kindOf", async () => {
  const graft = tool("graft_search", "Поиск по графу исходного кода");
  const gateway = createServerToolGateway({
    targets: [graft],
    authorize: () => true,
    kindOf: (name) => name.startsWith("graft_") ? "mcp" : "internal",
  });
  const out: any = await gateway.execute("1", { tool_name: "graft_searchh" });
  const data = JSON.parse(out.content[0].text);
  expect(data.resolved.kind).toBe("mcp");
});

it("kindOf применяется и в ambiguous, и в details вызова", async () => {
  const a = tool("graft_search", "Поиск по графу");
  const b = tool("graft_find", "Поиск по графу");
  const gateway = createServerToolGateway({
    targets: [a, b],
    authorize: () => true,
    kindOf: (name) => name.startsWith("graft_") ? "mcp" : "internal",
  });
  const out: any = await gateway.execute("1", { request: "поиск по графу" });
  const data = JSON.parse(out.content[0].text);
  expect(data.status).toBe("ambiguous");
  for (const choice of data.choices) expect(choice.kind).toBe("mcp");
  const direct: any = await gateway.execute("2", { tool_name: "graft_search", arguments: { action: "x" } });
  expect(direct.details.gateway.kind).toBe("mcp");
});

it("list-массив уходит в аргументы, а boolean list не попадает", async () => {
  const reminders = {
    name: "apple_reminders_list",
    description: "Список напоминаний",
    parameters: Type.Object({ list: Type.Optional(Type.Array(Type.String())) }, { additionalProperties: false }),
    execute: vi.fn(async (_id: string, args: unknown) => ({ content: [{ type: "text", text: JSON.stringify(args) }] })),
  };
  const gateway = createServerToolGateway({ targets: [reminders], authorize: () => true });
  await gateway.execute("1", { tool_name: "apple_reminders_list", list: ["Семья", "Работа"] });
  expect(reminders.execute).toHaveBeenCalledWith("1", { list: ["Семья", "Работа"] }, undefined, undefined);
  await gateway.execute("2", { tool_name: "apple_reminders_list", list: true });
  expect(reminders.execute).toHaveBeenLastCalledWith("2", {}, undefined, undefined);
});

it("вопрос о возможностях переживает лишние слова и плоский list", async () => {
  const gateway = createServerToolGateway({ targets: [tool("taskflow_project_run", "Операции проекта")], authorize: () => true });
  for (const req of ["что ты умеешь делать", "что ты можешь"]) {
    const out: any = await gateway.execute("1", { request: req });
    expect(JSON.parse(out.content[0].text).available).toBeTruthy();
  }
  const withList: any = await gateway.execute("2", { request: "что ты умеешь", list: "all" });
  expect(JSON.parse(withList.content[0].text).available).toBeTruthy();
});
