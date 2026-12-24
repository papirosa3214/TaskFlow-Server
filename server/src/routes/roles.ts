import {hasRoleInstructionFiles,initializeRoleInstructionFiles} from "../runtime/roleFilePrompt.js";
import { hermesNativeModels } from "../runtime/hermesModelCatalog.js";
import { hermesPilotEnabled } from "../runtime/hermesNativeChat.js";
import { hermesTeamProfile } from "../runtime/hermesTeamProfile.js";
import { isOwner } from "../access.js";
import { applyOverride, revision } from "../lib/roleContextResolver.js";
import { projectRoleForList, projectionOf } from "../lib/windowProjection.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import db, { withOwnerChatCreation } from "../db.js";
import { ensurePersonalRoom } from "../lib/chatRooms.js";
import { authOrApiToken, ownerOrApiToken } from "../auth.js";
import { piRuntime } from "../runtime/index.js";
import { agentBinary, discoverExternalAgents, syncExternalAgents } from "../lib/externalAgents.js";
import { externalAgentCatalog } from "../runtime/externalAgentSession.js";
import { thinkingLabelsFor } from "../runtime/thinkingLevels.js";
import {
  ROLE_NAMES,
  allRoles,
  externalRuntime,
  loadRoleRouting,
  roleTitle,
  refreshRoles,
  rolePromptText,
  roleUserId,
  type RoleName,
} from "../roleRouting.js";
import { inProcessToolNames, taskflowTools } from "../runtime/inProcessRun.js";
import { qualifyModelRef, roleModelOptions } from "../runtime/modelCatalog.js";
import { roleIntegrations } from "../runtime/roleIntegrations.js";

type ProfileConfig = {
  mcpServers?: {
    taskflow?: {
      env?: Record<string, string>;
    };
  };
};

const ROLE_PROFILES_DIR = path.resolve(
  process.env.TASKFLOW_ROLE_PROFILES_DIR ??
    path.join(process.env.HOME ?? ".", ".pi", "agent", "taskflow-profiles"),
);

/** Ключ роли: он же часть id учётки role_<ключ> и имя в role-routing.yaml. */
const ROLE_KEY_RE = /^[a-z][a-z0-9_]{1,31}$/;
const RESERVED_ROLE_KEYS = new Set([
  "owner",
  "agent",
  "viewer",
  "orchestrator",
  "service",
]);

function isRole(value: string): value is RoleName {
  return ROLE_NAMES.includes(value as RoleName);
}

function readRoleTools(role: RoleName): string[] {
  return inProcessToolNames(role);
}

/** Системный промпт роли: roles.prompt, пустая — файл scripts/role-prompts.
 *  Не колонка users.prompt: она у ролевых учёток пуста, и вторая копия
 *  гарантированно разъехалась бы с первой. */
function readRolePrompt(role: RoleName): string {
  const text = rolePromptText(role);
  if (text === null) throw new Error("нет инструкции роли");
  return text;
}

/** Учётка роли в users — кого диспетчер ставит исполнителем и чьим именем
 *  роль подписана на экране. */
function roleAccount(role: RoleName) {
  return db
    .prepare(
      `SELECT id, name, permissions, status, last_seen_at, avatar_url
         FROM users
        WHERE role_key = ? AND role = 'agent' AND type = 'ai'
        ORDER BY created_at
        LIMIT 1`,
    )
    .get(role) as
    | {
        id: string;
        name: string;
        avatar_url?: string | null;
        permissions: string | null;
        status: string | null;
        last_seen_at: string | null;
      }
    | undefined;
}

/** Лесенка попыток для модели роли. Политики привязаны не к роли, а к
 *  модели и причине отказа — поэтому берём их по модели из routing. */
function attemptPolicyFor(model: string | undefined) {
  if (!model) return [];
  return db
    .prepare(
      `SELECT reason_code, from_model, to_model, max_attempts, cooldown_seconds
         FROM attempt_policies
        WHERE from_model = ?
        ORDER BY reason_code`,
    )
    .all(model) as Array<{
    reason_code: string;
    from_model: string;
    to_model: string | null;
    max_attempts: number;
    cooldown_seconds: number;
  }>;
}

/** Чем роль занята прямо сейчас: активная карточка, отданная этой роли.
 *  Читается по dispatched_role — той самой колонке, которую заполняет
 *  диспетчер, а не по assignee_id: исполнитель у всех ролей один Pi. */
function currentWorkOf(role: RoleName) {
  return db
    .prepare(
      `SELECT id, title, agent_state, agent_heartbeat_at
         FROM tasks
        WHERE status = 'active' AND dispatched_role = ?
        ORDER BY CASE agent_state
                   WHEN 'in_progress' THEN 0
                   WHEN 'blocked' THEN 1
                   WHEN 'review' THEN 2
                   ELSE 3
                 END,
                 dispatched_at DESC
        LIMIT 1`,
    )
    .get(role) as
    | {
        id: string;
        title: string;
        agent_state: string | null;
        agent_heartbeat_at: string | null;
      }
    | undefined;
}

export type RoleStatus = "ready" | "working" | "blocked" | "unavailable";

/** Человеческие подписи статусов — экран показывает их как есть. */
const STATUS_TITLES_RU: Record<RoleStatus, string> = {
  ready: "Готова",
  working: "Работает",
  blocked: "Заблокирована",
  unavailable: "Недоступна",
};

/**
 * Собранный профиль роли — единый фасад над готовыми источниками
 * (раздел 5 спецификации от 14.09.2026): промпты в scripts/role-prompts,
 * навыки в role_skills, MCP-allowlist в профилях Pi, модель и оболочка в
 * role-routing.yaml, лесенка попыток в attempt_policies, учётка в users.
 *
 * Ничего из этого не копируется в новую таблицу: экран и runtime обязаны
 * читать ОДНИ И ТЕ ЖЕ данные, иначе карточка роли в интерфейсе покажет
 * одно, а Pi запустится с другим — ровно то расхождение, ради которого
 * этот фасад и заводится.
 *
 * Сломанный источник роль не роняет: проблемы собираются в problems, роль
 * становится «Недоступна», а остальные семь продолжают показываться.
 * Раньше отсутствие одного файла профиля обрушивало весь список — экран
 * «Команда» оставался пустым вместо одной проблемной строки.
 */
/** Инструмент роли для экрана «Команда»: имя плюс текст, который видит
 *  сама модель. Источник — определение тула в runtime, а не список имён из
 *  MCP-профиля: у ролей, работающих внутри сервера, MCP нет вовсе, а список
 *  имён не объясняет ничего (владелец 12.10.2026: «чтобы у меня на айфоне
 *  все это отображалось… что какой инструмент, что делает»). */
function roleToolDetails(role: RoleName, names?: string[]): Array<{ name: string; description: string | null }> {
  let descriptions = new Map<string, string>();
  try {
    descriptions = new Map(taskflowTools(role, null).map((t) => [t.name, String(t.description ?? "")]));
  } catch {
    // Определения не собрались — отдаём имена без описаний, а не роняем экран.
  }
  return (names ?? [...descriptions.keys()]).map((name) => ({ name, description: descriptions.get(name) ?? null }));
}

/** Навыки роли из папки: имя — имя каталога, описание — поле description
 *  из шапки SKILL.md. Читается синхронно и дёшево: файлы маленькие, роли
 *  десятки. Папки-симлинки раскрываем (роль получает навыки ссылками). */
function mergeRoleSkills(
  role: RoleName,
  изБазы: Array<{ skill_name: string; description: string | null }>,
): Array<{ skill_name: string; description: string | null }> {
  const root = path.resolve(
    process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(), "taskflow", "roles"),
  );
  const skillsDir = path.join(root, role, "skills");
  const found = new Map<string, string | null>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    names = [];
  }
  for (const name of names.sort()) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    found.set(name, skillDescription(text));
  }
  for (const row of изБазы) {
    if (!found.has(row.skill_name)) found.set(row.skill_name, row.description);
  }
  return [...found.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([skill_name, description]) => ({ skill_name, description }));
}

/** Описание навыка из YAML-шапки: `description:` и всё, что под ним до
 *  следующего поля верхнего уровня или конца шапки. */
function skillDescription(markdown: string): string | null {
  const head = markdown.split(/^---$/m).slice(1, 2)[0] ?? "";
  const match = head.match(/^description:\s*(.*)$/m);
  if (!match) return null;
  const tail = head.slice(match.index! + match[0].length);
  const rest = tail.split(/\n(?=[a-zA-Z_]+:)/)[0];
  const value = [match[1], rest].join("\n").trim();
  return value || null;
}

function roleDetails(role: RoleName, piAlive: boolean) {
  const routing = loadRoleRouting();
  const problems: string[] = [];

  // Навыки роли для интерфейса. Источник — папка роли skills/<имя>/SKILL.md:
  // именно её рантайм читает в начале хода, и именно её владелец видит в
  // приложении (экран роли). Раньше отдавались строки из role_skills — там
  // по две-три служебные метки на роль, из-за чего список выглядел пустым и
  // не совпадал с тем, что реально работает. Записи из базы не теряем:
  // добавляем их к файловым, если таких навыков в папке нет.
  const навыкиИзБазы = db
    .prepare(
      `SELECT skill_name, description
         FROM role_skills
        WHERE role = ?
        ORDER BY skill_name`,
    )
    .all(role) as Array<{ skill_name: string; description: string | null }>;
  const навыки = role === "hermes" ? [] : mergeRoleSkills(role, навыкиИзБазы);

  // Внешний агент (Claude Code и т. п.) живёт в своём окружении: профиля Pi,
  // промпта роли и модели в маршрутизации у него нет — проверяем только, что
  // он установлен на машине.
  const external = externalRuntime(role);
  let tools: string[] = [];
  let prompt = "";
  if (!external) {
    try {
      tools = readRoleTools(role);
    } catch (err) {
      problems.push(`MCP-профиль не читается: ${(err as Error).message}`);
    }
    try {
      prompt = readRolePrompt(role);
    } catch {
      problems.push("системный промпт роли не найден");
    }
  } else if (!agentBinary(external)) {
    problems.push("агент не найден на машине — нажми «Найти агентов»");
  }

  const account = roleAccount(role);
  if (!account) problems.push("нет учётки роли в системе");

  // Внешний агент: модель, которую он сам назвал в последнем ходе.
  const model = external
    ? ((db.prepare("SELECT last_model FROM roles WHERE key = ?").get(role) as { last_model: string | null } | undefined)?.last_model ?? null)
    : routing.models[role];
  if (!external && !model) problems.push("в маршрутизации не задана модель");

  const work = currentWorkOf(role);

  // Статус роли (раздел 9). Здоровье Pi в восемь строк НЕ копируется:
  // при живом Pi роль может быть недоступна из-за собственной сломанной
  // конфигурации, и наоборот — исправная конфигурация бесполезна, если
  // исполнять некому.
  // problems — проблемы САМОЙ роли: её промпт, профиль, учётка, модель.
  // Остановленный исполнитель сюда НЕ попадает, хотя роль из-за него тоже
  // недоступна. Причина одна на все восемь, и, размноженная по строкам,
  // она читается как восемь разных поломок — экран показывал бы стену
  // тревоги там, где чинить надо ровно одно и в другом месте.
  let status: RoleStatus;
  if (problems.length) {
    status = "unavailable";
  } else if (!piAlive && !external) {
    status = "unavailable";
  } else if (work?.agent_state === "in_progress") {
    status = "working";
  } else if (work?.agent_state === "blocked") {
    status = "blocked";
  } else {
    status = "ready";
  }

  const record = allRoles().find((r) => r.key === role);

  return {
    role,
    // Имя из учётки, а не из словаря в коде: владелец переименует роль в
    // одном месте, и экран это подхватит. Учётки role_<ключ> может не быть
    // (Помощник владельца живёт на u-secretary) — тогда название из таблицы ролей,
    // а не голый ключ: владелец 27.09.2026 видел в исполнителях «secretary».
    title: account?.name ?? roleTitle(role),
    /** «Чем занимается» — строка для Помощника владельца; правится на экране «Команда». */
    summary: record?.summary ?? "",
    /** Отключённая роль в работу не берётся, но в списке «Команды» видна. */
    enabled: record?.enabled ?? false,
    account_id: account?.id ?? null,
    status,
    status_title: STATUS_TITLES_RU[status],
    /** Жив ли исполнитель. Отдельно от problems: это общая причина, а не
     *  свойство роли, и показывать её надо один раз на список. */
    runtime_ready: piAlive,
    problems,
    prompt,
    // Посчитано выше как `навыки`; в ответе API поле называется skills —
    // без явного переименования сборка не проходит (ошибка была в коммите
    // c04564a7 от 18.10.2026, до правок по Things3).
    skills: навыки,
    tools,
    tools_detail: roleToolDetails(role, tools),
    // Descriptions of operations inside the same universal taskflow tool.
    operations_detail: roleToolDetails(role),
    permissions: account?.permissions ?? null,
    model,
    default_shell: routing.defaults[role],
    // 18.09.2026 (карточка f3108dcc): добавляем runtime_id — фасадное
    // поле, указывающее на рантайм. Сейчас всегда "runtime:pi". UI
    // продолжает читать default_shell (legacy-alias), новое поле — для
    // новых потребителей (/api/runtime/*).
    runtime_id: "runtime:pi",
    /** pi — внутренняя роль; иначе внешний агент (claude-code, …) в своём окружении. */
    runtime: external ?? "pi",
    avatar_url: account?.avatar_url ?? null,
    // iOS разбирает fallbacks и attempt_policy как обязательные списки: null уронил бы всю «Команду».
    fallbacks: routing.fallbacks[role] ?? [],
    attempt_policy: model ? attemptPolicyFor(model) : [],
    current_task: work
      ? { id: work.id, title: work.title, state: work.agent_state }
      : null,
    last_activity: work?.agent_heartbeat_at ?? account?.last_seen_at ?? null,
  };
}

/**
 * Готов ли сам PiRuntime к запуску хода.
 *
 * task_intake_mode регулирует только автоматический intake карточек. Он не
 * означает, что процесс runtime остановлен, и не должен делать каждую роль
 * недоступной для явного вызова владельцем или другой ролью.
 */
async function piAlive(): Promise<boolean> {
  try {
    const { piRuntime } = await import("../runtime/PiRuntimeAdapter.js");
    const { RUNTIME_ID_PI } = await import("../runtime/types.js");
    // PiRuntime встроен в этот процесс: если модуль загружен, исполнитель
    // можно запустить для любого явного вызова. Его status() сейчас читает
    // task_intake_mode в отдельной проверке и потому здесь не используется.
    return piRuntime.id === RUNTIME_ID_PI;
  } catch {
    return false;
  }
}

/** Кэш готовности роли: roleKey -> готов к пробуждению. Обновляется при
 *  каждом /api/roles, чтобы /api/agents не делал свой обход ролей.
 *  Присутствие агента = «его можно разбудить», а не «стучался минуту назад». */
const roleReadiness = new Map<string, boolean>();
const ROLE_READINESS_TTL_MS = 5_000;
let roleReadinessCheckedAt = 0;
let roleReadinessRuntimeReady = false;
let roleReadinessRefresh: Promise<boolean> | null = null;

export function roleKeyHealth(roleKey: string): boolean {
  return roleReadiness.get(roleKey) ?? false;
}

/** Обновляет готовность к вызову до ответа /api/agents.
 *  Этот же снимок используют каталог ролей и межролевые инструменты.
 *  Короткий TTL сглаживает параллельные запросы, не завися от порядка
 *  между /api/agents и /api/roles.
 */
export async function refreshRoleReadiness(force = false): Promise<boolean> {
  if (!force && Date.now() - roleReadinessCheckedAt < ROLE_READINESS_TTL_MS) {
    return roleReadinessRuntimeReady;
  }
  if (roleReadinessRefresh) return roleReadinessRefresh;

  roleReadinessRefresh = (async () => {
    const alive = await piAlive();
    for (const role of allRoles().map((r) => r.key)) {
      roleReadiness.set(role, roleDetails(role, alive).status !== "unavailable");
    }
    roleReadinessRuntimeReady = alive;
    roleReadinessCheckedAt = Date.now();
    return alive;
  })();
  try {
    return await roleReadinessRefresh;
  } finally {
    roleReadinessRefresh = null;
  }
}

/** Register the role catalog, role prompts, and account-role lookup routes. */
export function registerRoleRoutes(app: FastifyInstance): void {
  const authPre = authOrApiToken;

  // Внешние агенты (Claude Code, Codex, …): что установлено на машине и кто
  // заведён участником. «Обновить» заводит найденных участниками сама.
  app.get("/api/external-agents", { preHandler: authPre }, async () => ({ agents: discoverExternalAgents() }));
  app.post("/api/external-agents/refresh", { preHandler: ownerOrApiToken }, async (req) => {
    // runtimes — завести только названных; без него — всех найденных.
    const runtimes = (req.body as { runtimes?: unknown } | undefined)?.runtimes;
    const only = Array.isArray(runtimes) ? runtimes.filter((r): r is string => typeof r === "string") : undefined;
    return { agents: await syncExternalAgents(fetch, only) };
  });
  // Модели для пилюли в окне ввода чата: у внешнего агента — его каталог,
  // у роли Pi — доступные модели Pi. current — чем роль работает сейчас.
  app.get<{ Params: { role: string } }>("/api/roles/:role/models", { preHandler: authPre }, async (req, reply) => {
    const role = req.params.role;
    if (!allRoles().some((r) => r.key === role)) return reply.code(404).send({ error: "роль не найдена" });
    const chatId = (req.query as {chat_id?:unknown}|undefined)?.chat_id;
    if (typeof chatId === "string" && hermesPilotEnabled(chatId,role)) {
      const ownerId = (req as any).userId;
      if (!isOwner(ownerId) || !db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chatId,ownerId))
        return reply.code(404).send({error:"Чат не найден"});
      const catalog = await hermesNativeModels();
      return {current:catalog.current, hermesNative:true, models:catalog.models.map(model=>({
        id:model.id,title:model.title,provider:model.provider,modelId:model.modelId,
      }))};
    }
    const external = externalRuntime(role);
    if (external) {
      const last = (db.prepare("SELECT last_model FROM roles WHERE key = ?").get(role) as { last_model: string | null } | undefined)?.last_model ?? null;
      // Внешний агент называет модели и уровни размышлений сам (ACP). Подписи —
      // русские: «xhigh» в пилюле читается как опечатка, а не как настройка.
      // Список — из БД: опрос агента только по явному refresh=1 (кнопка
      // «Обновить»), иначе каждый показ пикера оставлял пустую сессию в его
      // приложении (владелец 02.12.2026).
      const catalog = await externalAgentCatalog(external, {
        probeWhenEmpty: external === "grok-build",
        refresh: String((req.query as { refresh?: unknown } | undefined)?.refresh ?? "") === "1",
      });
      const levels = catalog.thinkingLevels;
      const labels = thinkingLabelsFor(levels);
      return {
        current: external === "grok-build" && !catalog.models.some((model) => model.id === last)
          ? catalog.currentModel ?? catalog.models[0]?.id ?? null
          : last,
        models: catalog.models.map((model) => ({
          ...model,
          ...(levels.length ? { thinkingLevels: levels, thinkingLevelLabels: labels } : {}),
        })),
      };
    }
    const allModels = await piRuntime.listModels().catch(() => []);
    const requester = (req as any).userId;
    const mayUsePlan = typeof chatId === "string" && isOwner(requester) && !!db.prepare(
      "SELECT 1 FROM chats c JOIN chat_members m ON m.chat_id=c.id AND m.member_id=? " +
      "WHERE c.id=? AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=c.id)=2 AND EXISTS(SELECT 1 FROM chat_members x JOIN users a ON a.id=x.member_id WHERE x.chat_id=c.id AND a.type='ai') AND c.task_id IS NULL AND (c.room_kind IS NULL OR c.room_kind IN ('personal','dm')) " +
      "AND c.closed_at IS NULL AND c.archived_at IS NULL"
    ).get(requester,chatId);
    const models = mayUsePlan ? allModels : allModels.filter(m => m.provider !== "chatgpt-plan");
    return {
      // Модель роли — тоже «провайдер/модель»: одинаковые имена у разных
      // провайдеров иначе неразличимы (карточка e11eae7a, пункт 1).
      current: qualifyModelRef(loadRoleRouting().models[role] ?? null),
      // Модели разных провайдеров не сливаются: id всегда «провайдер/модель».
      models: roleModelOptions(models),
    };
  });

  app.get<{ Querystring: { all?: string; projection?: string } }>(
    "/api/roles",
    { preHandler: authPre },
    async (req) => {
      // Общий режим читается один раз, готовность ролей строится из того же снимка.
      const alive = await refreshRoleReadiness(true);
      // ?all=1 — вместе с отключёнными: экрану «Команда» их надо показать,
      // чтобы было что включить обратно. Без него — только рабочие роли.
      const keys = req.query.all === "1" ? allRoles().map((r) => r.key) : ROLE_NAMES;
      // Лёгкая проекция для списка (29.10.2026): без системного промпта,
      // навыков и описаний операций — они весили 517 КБ из 839 КБ ответа,
      // а показываются только в карточке роли и редакторе инструкции.
      // Полный профиль берётся точечно: GET /api/roles/:role.
      const projection = projectionOf(req.query);
      return {
        roles: await Promise.all(keys.map(async (role) => {
          const details = roleDetails(role, alive);
          return projection === "list" ? projectRoleForList(details) : hermesTeamProfile(details,isOwner((req as any).userId));
        })),
      };
    },
  );

  // Экран «Команда»: роль заводится одним действием — запись в roles и
  // учётка role_<ключ> (ai, без пароля и ключа: агент работает внутри
  // сервера). Модель — существующим PUT /api/runtime/routing/:role;
  // до этого новой роли достаётся модель по умолчанию.
  app.post<{ Body: { key?: unknown; title?: unknown; summary?: unknown; prompt?: unknown } }>(
    "/api/roles",
    { preHandler: ownerOrApiToken },
    async (req, reply) => {
      const actorId = (req as any).userId;
      if (!db.prepare("SELECT 1 FROM users WHERE id=? AND role='owner'").get(actorId)) return reply.code(403).send({error:"Роли и их чаты создаёт только владелец"});
      const body = req.body ?? {};
      const key = typeof body.key === "string" ? body.key.trim() : "";
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const summary = typeof body.summary === "string" ? body.summary.trim() : "";
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!ROLE_KEY_RE.test(key)) {
        return reply.code(422).send({
          error: "ключ роли — латиница в нижнем регистре, цифры и _, от 2 до 32 знаков",
        });
      }
      if (RESERVED_ROLE_KEYS.has(key)) {
        return reply.code(422).send({ error: "этот ключ роли зарезервирован системой" });
      }
      if (!title) return reply.code(422).send({ error: "нужно название роли" });
      if (allRoles().some((r) => r.key === key)) {
        return reply.code(409).send({ error: "роль с таким ключом уже есть" });
      }

      const userId = roleUserId(key);
      if (db.prepare("SELECT 1 FROM users WHERE id = ?").get(userId)) {
        return reply.code(409).send({
          error: "учётная запись с каноническим id этой роли уже существует",
        });
      }
      initializeRoleInstructionFiles(key,title,summary,prompt);
      withOwnerChatCreation(actorId, () => {
        const position = (
          db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM roles").get() as { p: number }
        ).p;
        db.prepare(
          "INSERT INTO roles (key, title, summary, enabled, position, prompt) VALUES (?, ?, ?, 1, ?, ?)",
        ).run(key, title, summary, position, null);
        db.prepare(
          `INSERT INTO users
             (id, name, email, password_hash, role, role_key, type, is_system_bot,
              profile, initials, avatar_color)
           VALUES (?, ?, ?, '!no-login', 'agent', ?, 'ai', 1, ?, ?, '#8E8E93')`,
        ).run(
          userId,
          title,
          `${key.replace(/_/g, "-")}@taskflow.local`,
          key,
          key,
          title.slice(0, 1).toUpperCase(),
        );
        ensurePersonalRoom(userId);
      });
      refreshRoles();
      return reply.code(201).send(roleDetails(key, await piAlive()));
    },
  );

  // Правка роли: название, «чем занимается», инструкция, включена, порядок.
  // Роль не удаляется — отключается, чтобы не терялась история её задач.
  app.patch<{
    Params: { role: string };
    Body: { title?: unknown; summary?: unknown; prompt?: unknown; enabled?: unknown; position?: unknown };
  }>(
    "/api/roles/:role",
    { preHandler: ownerOrApiToken },
    async (req, reply) => {
      const key = req.params.role;
      if (!allRoles().some((r) => r.key === key)) {
        return reply.code(404).send({ error: "роль не найдена" });
      }
      const body = req.body ?? {};
      if (body.enabled === true && !db.prepare("SELECT 1 FROM users WHERE id=? AND role='owner'").get((req as any).userId))
        return reply.code(403).send({error:"Включить роль и её личный чат может только владелец"});
      const sets: string[] = [];
      const values: unknown[] = [];
      let title: string | null = null;

      if (body.title !== undefined) {
        if (typeof body.title !== "string" || !body.title.trim()) {
          return reply.code(422).send({ error: "название роли не может быть пустым" });
        }
        title = body.title.trim();
        sets.push("title = ?");
        values.push(title);
      }
      if (body.summary !== undefined) {
        if (typeof body.summary !== "string") {
          return reply.code(422).send({ error: "«чем занимается» — строка" });
        }
        sets.push("summary = ?");
        values.push(body.summary.trim());
      }
      if (body.prompt !== undefined) {
        if (hasRoleInstructionFiles(key))return reply.code(410).send({error:"Правь один из трёх файлов в профиле роли."});
        if (body.prompt !== null && typeof body.prompt !== "string") {
          return reply.code(422).send({ error: "инструкция роли — строка" });
        }
        // Пустая строка или null — вернуться к файлу scripts/role-prompts.
        sets.push("prompt = ?");
        values.push(typeof body.prompt === "string" && body.prompt.trim() ? body.prompt : null);
      }
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") {
          return reply.code(422).send({ error: "enabled — true или false" });
        }
        sets.push("enabled = ?", "disabled_source = ?");
        // Источник выключения: рука владельца или discovery внешних агентов
        // (roles.disabled_source, миграция 221). Обнаружение не включает
        // обратно то, что владелец выключил сам (15.11.2026).
        values.push(body.enabled ? 1 : 0, body.enabled ? null : "owner");
      }
      if (body.position !== undefined) {
        if (typeof body.position !== "number" || !Number.isInteger(body.position)) {
          return reply.code(422).send({ error: "position — целое число" });
        }
        sets.push("position = ?");
        values.push(body.position);
      }
      if (!sets.length) return reply.code(422).send({ error: "нечего менять" });

      db.transaction(() => {
        if (body.prompt !== undefined) {
          applyOverride({scope:"role",roleKey:key,layer:"role.prompt",text:typeof body.prompt === "string" ? body.prompt : "",action:body.prompt ? "set" : "reset",expectedVersion:revision("role",key,"role.prompt"),sourceKind:"db",sourceRef:"roles.prompt",createdBy:(req as any).userId});
        }
        db.prepare(`UPDATE roles SET ${sets.join(", ")} WHERE key = ?`).run(...values, key);
        // Экран и лента подписывают роль именем учётки — держим их вместе.
        if (title !== null) {
          db.prepare("UPDATE users SET name = ? WHERE id = ?").run(title, roleUserId(key));
        }
      })();
      refreshRoles();
      if (body.enabled === true) ensurePersonalRoom(roleUserId(key), (req as any).userId);
      return roleDetails(key, await piAlive());
    },
  );

  app.get<{ Params: { role: string } }>(
    "/api/roles/:role",
    { preHandler: authPre },
    async (req, reply) => {
      if (!isRole(req.params.role)) {
        return reply.code(404).send({ error: "роль не найдена" });
      }
      // Сведения об интеграциях роли — отдельным блоком: каталог Composio
      // живёт во внешнем процессе, поэтому профиль роли не должен вставать
      // из-за него (таймаут и честный фолбэк — в roleIntegrations).
      const details = await hermesTeamProfile(roleDetails(req.params.role, await piAlive()),isOwner((req as any).userId));
      return req.params.role === "hermes" ? details : { ...details, integrations: await roleIntegrations(req.params.role) };
    },
  );

  app.post<{ Params: { role: string } }>(
    "/api/roles/:role/prompt",
    { preHandler: authPre },
    async (req, reply) => {
      if (!isRole(req.params.role)) {
        return reply.code(404).send({ error: "роль не найдена" });
      }
      const prompt = rolePromptText(req.params.role);
      if (prompt === null) {
        return reply
          .code(404)
          .send({ error: "системный промпт роли ещё не создан" });
      }
      return { role: req.params.role, prompt };
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/agents/:id/role",
    { preHandler: authPre },
    async (req, reply) => {
      const user = db
        .prepare("SELECT id, name, role_key, type FROM users WHERE id = ?")
        .get(req.params.id) as
        { id: string; name: string; role_key: string | null; type: string } | undefined;
      if (!user) return reply.code(404).send({ error: "Not found" });
      return {
        agent_id: user.id,
        name: user.name,
        role: user.role_key && isRole(user.role_key) ? user.role_key : null,
        type: user.type,
      };
    },
  );
}
