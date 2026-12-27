import { openUIInstruction } from "../lib/openUI.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { roleTitle } from "../roleRouting.js";

export const DELIVERY_STANDARD_NOTE_ID = "0f503d69-bf61-4482-b285-ec388d7d1e3a";

/** Постоянный инструментарий роли, отдельно от живого API и проектов задач. */
export function roleHome(role: string) {
  // В старом реестре встречаются дефисы; новые ключи API используют underscore.
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(role)) throw new Error("недопустимый ключ роли");
  const root = path.resolve(process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(), "taskflow", "roles"));
  const dir = path.join(root, role);
  // A root AGENTS.md is the owner-selected common source. Older installations
  // without it keep their local file until the explicit migration.
  const sharedAgents = path.join(root, "AGENTS.md");
  const usesSharedAgents = fs.lstatSync(sharedAgents, {throwIfNoEntry:false}) !== undefined;
  return {
    dir,
    system: path.join(dir, "SYSTEM.md"),
    agents: usesSharedAgents ? sharedAgents : path.join(dir, "AGENTS.md"),
    usesSharedAgents,
    skills: path.join(dir, "skills"),
    scripts: path.join(dir, "scripts"),
    workspace: path.join(dir, "workspace"),
    extensions: path.join(dir, "extensions"),
    prompts: path.join(dir, "prompts"),
  };
}

export function roleHomeInstruction(role: string): string {
  const home = roleHome(role);
  if(home.usesSharedAgents) return [
    `Папка роли: ${home.dir}.`,
    `Общие правила уже загружены из ${home.agents}. Не перечитывай их.`,
    `Навыки: ${home.skills}; скрипты: ${home.scripts}.`,
  ].join("\n");
  return [
    "Рядом с утверждением какого-либо факта ставь ссылку на источник, который об этом свидетельствует: файл со строкой (`src/…:1255`), документ TaskFlow (`note://<id>`), запись памяти или URL. Нет источника — так и скажи и не выдавай догадку за факт.",
    `Постоянная папка роли ${role}: ${home.dir}.`,
    `Системная инструкция роли: ${home.system}.`,
    `Создавай и изменяй навыки роли в ${home.skills}/<имя-навыка>/SKILL.md. Скрипты и файлы навыка храни рядом с его SKILL.md.`,
    `Перед тем как создать или изменить навык, прочитай ${path.join(path.dirname(home.dir), "SKILL-FORMAT.md")}: по имени и описанию из шапки SKILL.md оценщик JEV решает, давать ли навык в работу, — без внятного описания навык не попадёт туда, где нужен.`,
    "Повтор → навык. Перед работой поищи похожие случаи: свои навыки, taskflow_recall (память), taskflow_docs/taskflow_doc_read (документы и отчёты TaskFlow), taskflow_kb_search (база знаний), taskflow_my_tasks (свои прошлые задачи). После работы запиши себе заметку taskflow_remember: что было → причина → как сделал. "
      + "Если такая же работа или ошибка уже встречалась хотя бы раз, оформи навык или дополни существующий (как писать — навык writing-for-agents) и назови его в отчёте.",
    ...(role === "infra_engineer"
      ? ["Для инфраструктуры это обязательно: каждая починенная поломка, похожая на прошлую, становится навыком «признаки → причина → как чинить → как проверить»."]
      : []),
    ...(role === "builder"
      ? [
          "Нативный iOS-клиент (TaskFlowNativeBuild): исходник на настроенном Mac. Сначала получи разрешённую папку через taskflow_hosts, не угадывай абсолютный путь и не создавай локальный клон на сервере.",
          "Перед первой правкой прочитай AGENT-CYCLE.md на Mac через host. Отдельная рабочая ветка → Pull Request в main → CI и ревью → merge. Прямой push main запрещён. Сборка, симулятор и установка требуют отдельного поручения владельца.",
        ]
      : []),
    ...roleScriptsList(home.scripts),
    "Независимые чтения и проверки собирай в одну пачку: несколько операций TaskFlow — `taskflow_batch` (до 10), остальное — одной bash-командой. Один вызов инструмента — один поход к модели; двадцать команд по одной стоят двадцать походов, пачкой — один. Не добавляй к рабочей пачке обязательный статус в чат и не вставляй текстовые комментарии между вызовами одной логической операции; зависимые операции выполняй последовательно.",
    "Любое чтение данных — база, логи, списки файлов, карточки, выгрузки — делай скриптом в папке скриптов роли (навык script-instead-of-hands), а не руками: сначала формат (схема таблицы, структура файла), потом один запуск. Число шагов не важно — два запроса к одной таблице уже скрипт; порога «пять действий» нет. Схему базы узнавай до запросов (PRAGMA table_info, .schema), а не подбором имён колонок. Долгое (сборка, тесты, большой обход) — в фоне с логом, а не в ожидании. Объёмный поиск, список или выгрузку сворачивай в подготовленный документ (`taskflow_doc_write`) и отдавай владельцу выжимку со ссылкой, а не сырьё.",
    "Форма работы важнее «умности» модели (харнесс, вложение владельца 07.12.2026): программу, а не очередь вызовов — поиск, чтение нескольких файлов, фильтрация и вывод одним скриптом; структура раньше тела — дерево/outline/схема таблицы до чтения файлов, читай только совпавшие места; инструмент возвращает данные (file:line, поля, счётчики), а не сырой лог. Подробно — навык bulk-tooling.",
    "Поручение правки — конвейер из пяти вызовов, а не двадцать пять: (1) скрипт чтения и поиска всех мест, которые надо править; (2) скрипт правки всех выявленных мест за один запуск; (3) скрипт проверки валидности исправленных файлов (синтаксис, что старая формулировка не осталась); (4) один прогон тестов по изменённым файлам; (5) отчёт владельцу со ссылкой и коммитом.",
    "Свой ход сверяй цифрой, а не по памяти: сколько вызовов и походов к модели он стоил (скрипты calls-review.py, turn-cost.py).",
    `Общие скрипты этой роли храни в ${home.scripts}. Указывай абсолютный путь, когда работаешь из проекта задачи.`,
    "Готовые скрипты для частых разведок (поиск, база, тесты, git, проверка сервера, клиент на Mac) лежат в общей папке ~/taskflow/shared/scripts и доступны всем ролям: сначала бери готовый скрипт, новую команду не пиши.",
    `Рабочие файлы чата храни в назначенной сервером рабочей папке сессии. Не создавай сам папки тредов и сессий. В задаче работай в указанной папке проекта; инструментарий роли остаётся в ${home.dir}.`,
    "Не создавай инструментарий роли в исходниках API или в глобальной папке Pi. Доступ к TaskFlow и выбор модели настраивает сервер.",
    "Общий обязательный стандарт: Регламент сдачи работы ролями TaskFlow — Library → Norms.",
    `Перед работой прочитай taskflow_doc_read(id="${DELIVERY_STANDARD_NOTE_ID}"); документ открывается в приложении по внутренней ссылке note://${DELIVERY_STANDARD_NOTE_ID}. Автору — эта же ссылка в чате; веб-адрес 5180 больше не существует.`,
    "Сразу сохраняй человекочитаемый отчёт в документации задачи и передавай report_markdown вместе с result. Итоговый коммит и интеграцию выполняет ответственный из карточки; включай только изменения этой карточки. Не используй git add . / git add -A / git commit -a в общем грязном каталоге, чужие изменения сохраняй. Полный порядок и материалы передачи — в регламенте.",
  ].join("\n");
}

function writeOnce(file: string, text: string): void {
  try { fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

/** Wrapper лежит у роли; реализация серверного протокола обновляется с сервером. */
function scriptWrapper(name: string): string {
  const source = path.resolve(process.cwd(), "scripts", name);
  return "#!/usr/bin/env python3\n" +
    "# Серверный инструмент TaskFlow. Пользовательские скрипты хранятся рядом.\n" +
    "import runpy, sys\n" +
    `sys.path.insert(0, ${JSON.stringify(path.dirname(source))})\n` +
    `runpy.run_path(${JSON.stringify(source)}, run_name="__main__")\n`;
}

/** Минимальный SYSTEM.md для новой роли: без общего канона, только личность и папка. */
export function renderSystemPrompt(role: string, home: ReturnType<typeof roleHome>): string {
  const identity = `Ты — ${roleTitle(role)} в трекере TaskFlow (ключ роли: ${role}).`;
  const folder = [
    `- папка роли: ${home.dir}`,
    `- системная инструкция роли: ${home.system}`,
    `- навыки: ${home.skills}/<имя-навыка>/SKILL.md, скрипты и файлы навыка — рядом с его SKILL.md`,
    `- скрипты роли: ${home.scripts} (указывай абсолютный путь)`,
    `- рабочие файлы чата: ${home.workspace}`,
  ].join("\n");
  return [
    "# Системная инструкция роли",
    "",
    "## Кто ты",
    "",
    identity,
    "",
    home.usesSharedAgents ? "Твоё назначение — в ROLE.md. Общие правила содержатся в едином AGENTS.md и уже включены в контекст." : "Ты работаешь в трекере TaskFlow: карточки, роли, инструменты, ответственность за результат.",
    "",
    "## Твоя папка",
    "",
    folder,
  ].join("\n").replaceAll("{{OPENUI_COMPONENTS}}", () => openUIInstruction()).split("{{IDENTITY}}").join(identity).split("{{FOLDER}}").join(folder);
}

/** Папка роли и инструментарий; существующий SYSTEM.md не перезаписывается. */
export function ensureRoleHome(role: string, _options: { refreshSystem?: boolean } = {}) {
  const home = roleHome(role);
  // Старой папки сессий на уровне роли больше нет (владелец 04.12.2026):
  // всё живое — в workspace/sessions/.
  for (const directory of [home.dir, home.skills, home.scripts, home.workspace, home.extensions, home.prompts]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  writeOnce(home.system, renderSystemPrompt(role, home));
  writeOnce(path.join(home.scripts, "mcp_server.py"), scriptWrapper("mcp_server.py"));
  if (role === "researcher" || role === "secretary") writeOnce(path.join(home.scripts, "research_server.py"), scriptWrapper("research_server.py"));
  return home;
}

function filesUnder(source: string, target: string): string[] {
  if (!fs.statSync(source).isDirectory()) return [target];
  return fs.readdirSync(source).filter(n => !n.startsWith(".")).flatMap(n => filesUnder(path.join(source, n), path.join(target, n)));
}

/** Явный однократный импорт: оригиналы остаются, существующие навыки не смешиваются. */
export function importRoleResources(role: string, legacyDir: string, dryRun = false): string[] {
  const home = dryRun ? roleHome(role) : ensureRoleHome(role);
  const written: string[] = [];
  for (const name of ["skills", "scripts", "extensions", "prompts"] as const) {
    const sourceDir = path.join(legacyDir, name);
    if (!fs.existsSync(sourceDir)) continue;
    for (const entry of fs.readdirSync(sourceDir).filter(n => !n.startsWith("."))) {
      const source = path.join(sourceDir, entry);
      const target = path.join(home[name], entry);
      // Не дополняем существующий навык старыми скриптами: он уже может быть изменён владельцем.
      if (fs.existsSync(target)) continue;
      written.push(...filesUnder(source, target));
      if (!dryRun) fs.cpSync(source, target, { recursive: true, dereference: true, errorOnExist: true, force: false });
    }
  }
  const legacyAgents = path.join(legacyDir, "AGENTS.md");
  const marker = "legacy-import:" + crypto.createHash("sha256").update(path.resolve(legacyDir)).digest("hex");
  if (!home.usesSharedAgents && fs.existsSync(legacyAgents) && (!fs.existsSync(home.agents) || !fs.readFileSync(home.agents, "utf8").includes(marker))) {
    written.push(home.agents);
    if (!dryRun) fs.appendFileSync(home.agents, `\n<!-- ${marker} -->\n\n## Перенесённые инструкции\n\n${fs.readFileSync(legacyAgents, "utf8")}\n`);
  }
  return written;
}

/** Один путь для сессии. Без пользовательского чата тред технический и не попадает в UI. */
export function sessionPath(role: string, sessionKey: string, chatId?: string | null): string {
  const key = safeSessionKey(sessionKey);
  const thread = chatId ? `thread-${safeSessionKey(chatId)}` : `session-${key}`;
  return path.join(roleHome(role).workspace, "threads", thread, "sessions", key);
}

function safeSessionKey(key: string): string {
  if (!key || key !== key.trim() || key === "." || key === ".." || /[\\/\x00-\x1f]/.test(key))
    throw new Error("недопустимый ключ треда или сессии");
  return key;
}

export function sessionFilesPath(role: string, sessionKey: string, chatId?: string | null): string {
  return path.join(sessionPath(role, sessionKey, chatId), "files");
}

export function sessionHistoryFile(role: string, sessionKey: string, chatId?: string | null): string {
  return path.join(sessionPath(role, sessionKey, chatId), "messages.jsonl");
}

export function chatWorkspacePath(role: string, chatId: string, sessionKey: string = chatId): string {
  return sessionFilesPath(role, sessionKey, chatId);
}

export function prepareChatWorkspace(role: string, chatId: string, sessionKey: string = chatId): string {
  const directory = chatWorkspacePath(role, chatId, sessionKey);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function writeSessionContext(role: string, sessionKey: string, context: Record<string, unknown>, chatId?: string | null): void {
  const directory = sessionPath(role, sessionKey, chatId);
  const thread = path.dirname(path.dirname(directory));
  const contextDir = path.join(directory, "context");
  fs.mkdirSync(contextDir, { recursive: true, mode: 0o700 });
  const identity = { role, thread_id: chatId ?? null };
  writeOnce(path.join(thread, "thread.json"), JSON.stringify(identity, null, 2) + "\n");
  writeOnce(path.join(directory, "session.json"), JSON.stringify({ ...identity, session_id: sessionKey }, null, 2) + "\n");
  const file = path.join(contextDir, "snapshot.json");
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...context, ...identity, chat_id: chatId ?? null, session_id: sessionKey }, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function touchSessionContext(role: string, sessionKey: string, patch: Record<string, unknown>, chatId?: string | null): void {
  const previous = readSessionContext(role, sessionKey, chatId) ?? {};
  writeSessionContext(role, sessionKey, { ...previous, ...patch, updated_at: new Date().toISOString() }, chatId);
}

export function readSessionContext(role: string, sessionKey: string, chatId?: string | null): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(sessionPath(role,sessionKey,chatId),"context","snapshot.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function chatSessionCwd(role: string, chatId: string, sessionKey: string = chatId): string {
  return sessionFilesPath(role, sessionKey, chatId);
}

/** Provider session ID identifies the history header; the TaskFlow key identifies the folder. */
export async function prepareChatSessionDirectory(role: string, chatId: string, sessionId?: string | null, _legacyCwd?: string, _legacySessionDir?: string, targetCwd?: string, sessionKey: string = sessionId ?? chatId): Promise<string> {
  const directory = sessionPath(role, sessionKey, chatId);
  const files = prepareChatWorkspace(role, chatId, sessionKey);
  const effectiveCwd = targetCwd ?? files;
  if (!readSessionContext(role, sessionKey, chatId)) {
    writeSessionContext(role, sessionKey, {cwd:effectiveCwd,created_at:new Date().toISOString()},chatId);
  }
  if (!sessionId) return directory;
  const target = sessionHistoryFile(role, sessionKey, chatId);
  if (!fs.existsSync(target)) return directory;
  const text = fs.readFileSync(target, "utf8");
  const boundary = text.indexOf("\n");
  let header: { type?: string; id?: string; cwd?: string };
  try { header = JSON.parse(boundary === -1 ? text : text.slice(0, boundary)); } catch { return directory; }
  // A fresh provider generation can have a different journal in this logical session.
  if (header.type !== "session" || header.id !== sessionId) return directory;
  if (header.cwd === effectiveCwd) return directory;
  const migrated = JSON.stringify({ ...header, cwd: effectiveCwd }) + (boundary === -1 ? "\n" : text.slice(boundary));
  const backup = target + ".before-chat-workspace";
  if (!fs.existsSync(backup)) fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
  const temporary = target + ".workspace-tmp";
  fs.writeFileSync(temporary, migrated, { mode: 0o600 });
  fs.renameSync(temporary, target);
  return directory;
}

/** Своё у роли — текст AGENTS.md (то, что показывает и правит редактор). */
export function roleAgentsText(role: string): string {
  const home = roleHome(role);
  return fs.existsSync(home.agents) ? fs.readFileSync(home.agents, "utf8").replace(/\n$/, "") : "";
}

type GitRoleFile = string;

/** Коммит только файлов инструкций ролей (SYSTEM.md/ROLE.md/AGENTS.md).
 *  Возвращает true, если был создан коммит. Ошибки git не ломают запись. */
export function commitRoleInstructions(files?: GitRoleFile[], message = "Правка инструкций роли", author = "TaskFlow Roles"): boolean {
  const root = path.resolve(process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(), "taskflow", "roles"));
  if (!fs.existsSync(path.join(root, ".git"))) return false;
  try {
    const candidates = files?.length
      ? files
      : ["AGENTS.md", ...fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory())
          .flatMap(e => ["SYSTEM.md", "ROLE.md", "AGENTS.md"].map(n => path.join(e.name, n)))];
    const rels = [...new Set(candidates
      .map(f => path.relative(root, path.resolve(root, f)))
      .filter(rel => (rel === "AGENTS.md" || /^[^/]+\/(SYSTEM|ROLE|AGENTS)\.md$/.test(rel)) && fs.existsSync(path.join(root, rel))))];
    if (!rels.length) return false;
    const add = spawnSync("git", ["-C", root, "add", "--", ...rels], { encoding: "utf8" });
    if (add.status !== 0) return false;
    const diff = spawnSync("git", ["-C", root, "diff", "--cached", "--quiet", "--", ...rels], { stdio: "ignore" });
    if (diff.status === 0) return false;
    const commit = spawnSync("git", ["-C", root, "-c", "user.name=" + (author || "TaskFlow Roles"),
      "-c", "user.email=taskflow-roles@local", "commit", "-q", "-m", message, "--", ...rels], { stdio: "ignore" });
    return commit.status === 0;
  } catch { return false; }
}

/** Правка из редактора инструкций пишет прямо в AGENTS.md роли и коммитит
 *  её в git репозитория ролей (если он есть). Сбой git не отменяет запись. */
export function writeRoleAgents(role: string, text: string, author: string): void {
  const home = ensureRoleHome(role);
  if (home.usesSharedAgents) throw new Error("Общий AGENTS.md редактируется только через актуальный файл с проверкой версии.");
  fs.writeFileSync(home.agents, text.endsWith("\n") ? text : text + "\n", { mode: 0o600 });
  commitRoleInstructions([role + "/AGENTS.md"], `${role}: правка инструкции из приложения (${author})`, author);
}

/** Скрипты роли — строкой в инструкцию: сверка перед работой без обхода папок (владелец 07.11.2026). */
function roleScriptsList(dir: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n !== "mcp_server.py" && !n.includes(".bak") && !n.startsWith(".")).sort();
  } catch { return []; }
  return names.length ? [`Готовые скрипты роли (${dir}): ${names.join(", ")}. Подходящий — запускай, а не делай руками.`] : [];
}
