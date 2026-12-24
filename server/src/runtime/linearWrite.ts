// Узкий транспорт ЗАПИСИ в Linear через OAuth-приложение TaskFlow (карточка
// 20e30338). Отдельно от runtime/linearTransport.ts: тот намеренно разрешает
// только чтение. Здесь тоже нет произвольного GraphQL — наружу торчат ровно
// шесть фиксированных операций:
//
//   createIssue(input)                 — создать задачу (Issue → бэклог);
//   updateIssueState(issueId, stateId)  — сменить статус задачи;
//   createComment(issueId, body)        — добавить комментарий;
//   createIssueRelation(input)          — связать две задачи (blocks/related/
//                                          duplicate/similar); нужна стандарту
//                                          «связи ставить сразу»: без неё
//                                          порядок работ после импорта терялся;
//   fetchTeamStates(teamId)             — прочитать статусы workflow команды
//                                          (нужны, чтобы резолвить id по имени).
//
// Учётные данные живут в хранилище (LINEAR_TASKFLOW_CLIENT_ID/SECRET). В
// окружении сервера их нет: токен добывается отдельным helper-процессом
// scripts/linear_oauth.mjs, которого запускает vault-run.py и подставляет
// секреты только ему. Токен кэшируется в памяти процесса; на 401 берём новый.
// Сам токен нигде не печатается и на диск не пишется.

import { spawn } from "node:child_process";
import { EnvHttpProxyAgent } from "undici";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class LinearWriteError extends Error {
  constructor(message: string, public status = 502) { super(message); }
}

export type LinearTeamState = { id: string; name: string; type: string };

const ENDPOINT = "https://api.linear.app/graphql";
const TOKEN_MARGIN_MS = 60_000;
const COMMAND_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function vaultRunScript(): string {
  return process.env.TASKFLOW_VAULT_RUN ?? path.join(os.homedir(), ".claude", "vault-run.py");
}

/** Настроена ли запись: есть чем достать секрет (vault-run.py на месте). */
export function linearWriteConfigured(): boolean {
  return fs.existsSync(vaultRunScript());
}

let cachedToken: { value: string; expiresAt: number } | null = null;

/** Прочитать строку из helper; секреты в argv/вывод не попадают. */
function runHelper(): Promise<string> {
  const script = path.join(process.cwd(), "scripts", "linear_oauth.mjs");
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [
      vaultRunScript(),
      "--secret", "LINEAR_CLIENT_ID=LINEAR_TASKFLOW_CLIENT_ID",
      "--secret", "LINEAR_CLIENT_SECRET=LINEAR_TASKFLOW_CLIENT_SECRET",
      "--", process.execPath, script,
    ], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "", settled = false;
    const finish = (error?: Error, value?: string) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (error) { child.kill(); reject(error); } else resolve(value!);
    };
    const timer = setTimeout(() => finish(new LinearWriteError("Linear: получение токена не ответило вовремя.")), COMMAND_TIMEOUT_MS);
    child.on("error", () => finish(new LinearWriteError("Linear: не удалось запустить получение токена.")));
    child.stdout.on("data", chunk => { output += chunk; if (output.length > 64 * 1024) finish(new LinearWriteError("Linear: неожиданно большой ответ токена.")); });
    child.on("close", () => finish(undefined, output));
  });
}

async function fetchToken(): Promise<{ value: string; expiresAt: number }> {
  let raw: string;
  try { raw = await runHelper(); }
  catch (error) { throw error instanceof LinearWriteError ? error : new LinearWriteError("Linear: получение токена не удалось."); }
  let parsed: { access_token?: string; expires_in?: number; error?: string };
  try { parsed = JSON.parse(raw.trim()); } catch { throw new LinearWriteError("Linear: некорректный ответ токена."); }
  if (!parsed.access_token) throw new LinearWriteError("Linear: OAuth-приложение не выдало токен. Проверьте ключи LINEAR_TASKFLOW_* в хранилище.");
  return { value: parsed.access_token, expiresAt: Date.now() + Math.max(0, parsed.expires_in ?? 0) * 1000 };
}

async function accessToken(force = false): Promise<string> {
  if (!force && cachedToken && cachedToken.expiresAt - TOKEN_MARGIN_MS > Date.now()) return cachedToken.value;
  cachedToken = await fetchToken();
  return cachedToken.value;
}

// Прокси — явно на каждый запрос (14.10.2026). В процессе сервера SDK Pi
// ставит свой глобальный перехват, и NODE_USE_ENV_PROXY перестаёт действовать:
// запрос уходил напрямую с .110, а Linear с российского адреса отвечает 403
// «Linear is not available in Russia». Так отправка статусов не прошла ни разу
// с 06.10. Тот же приём, что у погоды в routes/widgets.ts.
let proxyDispatcher: EnvHttpProxyAgent | undefined;
function dispatcher(): EnvHttpProxyAgent | undefined {
  if (proxyDispatcher) return proxyDispatcher;
  if (!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)) return undefined;
  try { proxyDispatcher = new EnvHttpProxyAgent(); return proxyDispatcher; } catch { return undefined; }
}

type GraphqlResponse = { data?: any; errors?: Array<{ message?: string }> };

async function graphql(query: string, variables: Record<string, unknown>, retry = true): Promise<any> {
  const token = await accessToken();
  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(dispatcher() ? { dispatcher: dispatcher() } : {}),
    } as RequestInit);
  } catch (error) {
    throw new LinearWriteError(`Linear недоступен: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.status === 401 && retry) {
    // Токен отозван или истёк — берём новый и повторяем ровно один раз.
    cachedToken = null;
    await accessToken(true);
    return graphql(query, variables, false);
  }
  if (!response.ok) {
    // Причина отказа — в сообщение: «403» без текста неделю скрывал гео-блок.
    const reason = await response.text().then(t => { try { return JSON.parse(t).error ?? ""; } catch { return ""; } }).catch(() => "");
    throw new LinearWriteError(`Linear отклонил запрос (${response.status})${reason ? ": " + String(reason).slice(0, 200) : "."}`);
  }
  let payload: GraphqlResponse;
  try { payload = await response.json() as GraphqlResponse; } catch { throw new LinearWriteError("Linear вернул некорректный ответ."); }
  if (payload.errors?.length) throw new LinearWriteError(`Linear вернул ошибку: ${payload.errors.map(e => e.message || "без описания").join("; ").slice(0, 300)}`);
  return payload.data;
}

function assertUuid(value: string, what: string): void {
  if (typeof value !== "string" || !UUID.test(value)) throw new LinearWriteError(`Linear: некорректный ${what}.`, 400);
}

/** Статусы workflow команды — только чтение, для резолва id по имени. */
export async function fetchTeamStates(teamId: string): Promise<LinearTeamState[]> {
  assertUuid(teamId, "id команды");
  const data = await graphql(`query TaskFlowTeamStates($teamId: String!) {
    team(id: $teamId) { id states { nodes { id name type } } }
  }`, { teamId });
  const nodes = data?.team?.states?.nodes;
  if (!Array.isArray(nodes)) throw new LinearWriteError("Linear не вернул статусы команды.");
  return nodes.filter((s: any) => typeof s?.id === "string" && typeof s?.name === "string" && typeof s?.type === "string")
    .map((s: any) => ({ id: s.id, name: s.name, type: s.type }));
}

/** Сменить статус задачи. Только эта мутация, произвольный GraphQL не проходит. */
export async function updateIssueState(issueId: string, stateId: string): Promise<void> {
  assertUuid(issueId, "id задачи");
  assertUuid(stateId, "id статуса");
  const data = await graphql(`mutation TaskFlowIssueState($id: String!, $stateId: String!) {
    issueUpdate(id: $id, input: { stateId: $stateId }) { success issue { id state { id name type } } }
  }`, { id: issueId, stateId });
  if (!data?.issueUpdate?.success) throw new LinearWriteError("Linear не подтвердил смену статуса.");
}

/** Архив, возврат из архива и удаление в корзину (владелец 14.10.2026) —
 *  повтор того же действия над карточкой в TaskFlow. */
async function issueLifecycle(mutation: "issueArchive" | "issueUnarchive" | "issueDelete", issueId: string): Promise<void> {
  assertUuid(issueId, "id задачи");
  const data = await graphql(`mutation TaskFlowIssueLifecycle($id: String!) { ${mutation}(id: $id) { success } }`, { id: issueId });
  if (!data?.[mutation]?.success) throw new LinearWriteError(`Linear не подтвердил ${mutation}.`);
}
export const archiveIssue = (id: string) => issueLifecycle("issueArchive", id);
export const unarchiveIssue = (id: string) => issueLifecycle("issueUnarchive", id);
export const deleteIssue = (id: string) => issueLifecycle("issueDelete", id);

export type LinearIssue = { id: string; identifier: string; url: string };

export type LinearIssueInput = {
  teamId: string;
  title: string;
  description?: string;
  /** Статус команды; null — статус по умолчанию команды. */
  stateId?: string;
  /** 0 — без приоритета, 1 — срочный … 4 — низкий. */
  priority?: number;
};

/** Проверка входных данных создания задачи — без сети и без токена. */
export function assertIssueInput(input: LinearIssueInput): LinearIssueInput {
  assertUuid(input.teamId, "id команды");
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > 255) throw new LinearWriteError("Linear: нужен заголовок задачи до 255 символов.", 400);
  const description = input.description?.trim() || undefined;
  if (description && description.length > 50_000) throw new LinearWriteError("Linear: описание задачи больше 50000 символов.", 400);
  if (input.stateId !== undefined) assertUuid(input.stateId, "id статуса");
  const priority = input.priority;
  if (priority !== undefined && (!Number.isInteger(priority) || priority < 0 || priority > 4)) {
    throw new LinearWriteError("Linear: приоритет задаётся числом 0–4.", 400);
  }
  return { teamId: input.teamId, title, description, stateId: input.stateId, priority };
}

/** Создать задачу в Linear. Возвращает id, ключ вида MAK-12 и ссылку. */
export async function createIssue(input: LinearIssueInput): Promise<LinearIssue> {
  const clean = assertIssueInput(input);
  const data = await graphql(`mutation TaskFlowIssueCreate($teamId: String!, $title: String!, $description: String, $stateId: String, $priority: Int) {
    issueCreate(input: { teamId: $teamId, title: $title, description: $description, stateId: $stateId, priority: $priority }) {
      success issue { id identifier url }
    }
  }`, clean);
  const issue = data?.issueCreate?.issue;
  if (!data?.issueCreate?.success || typeof issue?.id !== "string") throw new LinearWriteError("Linear не подтвердил создание задачи.");
  return { id: issue.id, identifier: String(issue.identifier ?? ""), url: String(issue.url ?? "") };
}

/** Тип связи. `blocks` — одна задача держит другую (порядок работ). */
export type LinearRelationType = "blocks" | "related" | "duplicate" | "similar";

export type LinearRelationInput = {
  issueId: string;
  relatedIssueId: string;
  type: LinearRelationType;
};

const RELATION_TYPES = new Set<LinearRelationType>(["blocks", "related", "duplicate", "similar"]);

/** Проверка входа создания связи — без сети и без токена. */
export function assertRelationInput(input: LinearRelationInput): LinearRelationInput {
  assertUuid(input.issueId, "id задачи");
  assertUuid(input.relatedIssueId, "id связанной задачи");
  if (!RELATION_TYPES.has(input.type)) throw new LinearWriteError("Linear: тип связи — blocks, related, duplicate или similar.", 400);
  if (input.issueId === input.relatedIssueId) throw new LinearWriteError("Linear: нельзя связать задачу саму с собой.", 400);
  return input;
}

/**
 * Связать две задачи. Стандарт задач (docs/linear-issue-standard.md) требует
 * ставить «блокирует» сразу: после импорта связи становятся зависимостями, и
 * без них порядок работ теряется. Откат — обратная связь или удаление в Linear.
 */
export async function createIssueRelation(input: LinearRelationInput): Promise<{ id: string; type: string }> {
  const clean = assertRelationInput(input);
  const data = await graphql(`mutation TaskFlowIssueRelation($issueId: String!, $relatedIssueId: String!, $type: IssueRelationType!) {
    issueRelationCreate(input: { issueId: $issueId, relatedIssueId: $relatedIssueId, type: $type }) {
      success issueRelation { id type }
    }
  }`, clean);
  const relation = data?.issueRelationCreate?.issueRelation;
  if (!data?.issueRelationCreate?.success || typeof relation?.id !== "string") {
    throw new LinearWriteError("Linear не подтвердил связь задач.");
  }
  return { id: relation.id, type: String(relation.type ?? clean.type) };
}

/** Добавить комментарий к задаче. */
export async function createComment(issueId: string, body: string): Promise<void> {
  assertUuid(issueId, "id задачи");
  if (typeof body !== "string" || !body.trim() || body.length > 10_000) throw new LinearWriteError("Linear: некорректный текст комментария.", 400);
  const data = await graphql(`mutation TaskFlowIssueComment($id: String!, $body: String!) {
    commentCreate(input: { issueId: $id, body: $body }) { success comment { id } }
  }`, { id: issueId, body });
  if (!data?.commentCreate?.success) throw new LinearWriteError("Linear не подтвердил комментарий.");
}

/** Только для тестов: сбросить кэш токена. */
export function __resetLinearWriteToken(): void {
  cachedToken = null;
}
