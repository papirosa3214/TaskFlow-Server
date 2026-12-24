// Машина, на которой выполняется роль (правка 2 плана taskflow-mac-host).
//
// Одно правило решает всё остальное: host_id === null означает «как раньше»,
// то есть .110. Роль без явно назначенной машины не меняет поведение ни на
// строчку — иначе появление колонки сломало бы работающие задачи.
//
// Два источника назначения, в этом порядке:
//
//   1. слот (окно плана)   — точнее всего: конкретный шаг конкретного плана;
//   2. подзадача           — назначение на саму задачу.
//
// Если слот молчит, берётся назначение подзадачи, а если и оно молчит —
// машина не назначена вовсе. Наследование «от задачи к слоту» осознанно НЕ
// читается здесь: оно принадлежит слою, который ставит слоты (правка 9), и
// молча дублировало бы решение в двух местах.
//
// Молчаливого отката нет намеренно. Машина назначена, но офлайн — это ошибка
// словами («машина «mac» сейчас офлайн»), а не тихий переезд на .110: тихий
// переезд означал бы, что результат работы окажется не там, куда его ждали.
import fs from "node:fs";
import db from "../db.js";
import { LOCAL_MACHINE_ID } from "../host/machines.js";
import { HOSTS_CONFIG, hostRepoPath } from "./roleWorkspace.js";
import { isMachineOnline, resolveMachine } from "../host/gateway.js";

function subtaskHost(subtaskId: string): string | null {
  const row = db
    .prepare("SELECT host_id FROM subtasks WHERE id = ? LIMIT 1")
    .get(subtaskId) as { host_id?: string | null } | undefined;
  return row?.host_id ?? null;
}

/**
 * Машина роли или null, если назначения нет.
 *
 * Отдельной таблицы слотов в TaskFlow нет: «слот» — это подзадача с
 * plan_node_key, поэтому одного чтения достаточно. Наследование «от задачи к
 * подзадаче» здесь НЕ читается — оно принадлежит слою, который ставит слоты
 * (правка 9), и молча дублировало бы решение в двух местах.
 */
export function resolveRoleHost(taskId: string, subtaskId?: string | null, role?: string): string | null {
  const отПодзадачи = subtaskId ? subtaskHost(subtaskId) : null;
  if (отПодзадачи) return отПодзадачи;
  return taskHost(taskId) ?? (role ? roleDefaultHost(taskId, role) : null) ?? projectDefaultHost(taskId);
}

/**
 * Машина роли по умолчанию (roleDefaults в task-context-hosts.json): QA/дизайнер
 * на Mac при необходимости. Нативный iOS для всех ролей — Mac (17.11.2026).
 * Только если у проекта задачи на этой машине есть путь — иначе .110.
 */
function roleDefaultHost(taskId: string, role: string): string | null {
  try {
    const конфиг = JSON.parse(fs.readFileSync(HOSTS_CONFIG, "utf8")) as { roleDefaults?: Record<string, unknown> };
    const машина = конфиг.roleDefaults?.[role];
    return typeof машина === "string" && hostRepoPath(taskId, машина, false) ? машина : null;
  } catch {
    return null;
  }
}

/** Назначение машины на уровне задачи — задел на правку 9. */
function taskHost(taskId: string): string | null {
  const row = db
    .prepare("SELECT host_id FROM subtasks WHERE task_id = ? AND host_id IS NOT NULL LIMIT 1")
    .get(taskId) as { host_id?: string | null } | undefined;
  return row?.host_id ?? null;
}

/**
 * Человеческое объяснение, почему роль не может идти на машину.
 * null значит «всё в порядке, можно выполнять».
 */
export function roleHostError(machineId: string): string | null {
  const машина = resolveMachine(machineId);
  if (!машина) return `машина ${machineId} не заведена в реестре`;
  if (машина.revoked_at) return `ключ машины «${машина.name}» отозван`;
  if (!isMachineOnline(machineId)) {
    return `машина «${машина.name}» сейчас офлайн — подключите её и повторите`;
  }
  return null;
}

/**
 * Машина проекта есть, но сейчас офлайн — задача не падает, а ждёт в очереди и
 * стартует сама, когда машина подключится (владелец 20.11.2026). null — ждать нечего:
 * хоста нет (.110), машина онлайн, а неизвестная или отозванная машина — ошибка
 * настройки, её ожиданием не лечат.
 */
export function hostOfflineWait(taskId: string, role?: string): string | null {
  let host: string | null = null;
  try {
    host = resolveRoleHost(taskId, null, role);
  } catch {
    return null;
  }
  if (!host) return null;
  const машина = resolveMachine(host);
  if (!машина || машина.revoked_at) return null;
  return isMachineOnline(машина.id) ? null : `машина «${машина.name}» офлайн — ждём подключения`;
}

/** Проект задачи — нужен обеим ветвям, чтобы найти папку. */
export function taskProjectId(taskId: string): string | null {
  const row = db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(taskId) as
    | { project_id?: string | null }
    | undefined;
  return row?.project_id ?? null;
}
/** Любая роль работает на машине проекта; никакого согласования плана здесь нет. */
function projectDefaultHost(taskId:string):string|null {
 const row=db.prepare("SELECT p.machine_id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId) as {machine_id:string|null}|undefined;
 const machine=row?.machine_id;
 return machine && machine!==LOCAL_MACHINE_ID && hostRepoPath(taskId,machine,false)?machine:null;
}
