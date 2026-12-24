import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import db, { hashApiToken } from "./db.js";
import { devicesCheckSkipped } from "./lib/devicesCheck.js";
import { isOrchestrator, isSecretary } from "./access.js";
import { isServiceUser } from "./serviceUser.js";
import { touchActive } from "./activeAgent.js";
import { loadEnvFile } from "./env.js";

/**
 * Делегированные роли не удаляют объекты. Для помощницы разрешены
 * /api/projects/:id (архивирование) и /api/schedules/:id (удаление рутины
 * по прямому поручению владельца, без удаления созданных задач).
 * Purge и остальные DELETE остаются закрытыми общей дверью авторизации.
 */
function deleteForbidden(
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): boolean {
  const path = req.url.split("?")[0];
  const projectArchive = isSecretary(userId) && /^\/api\/projects\/[^/]+$/.test(path);
  // Explicit owner delegation: remove a routine, preserving its created tasks.
  const routineDelete = isSecretary(userId) && /^\/api\/schedules\/[^/]+$/.test(path);
  if (req.method !== "DELETE" || !isOrchestrator(userId) || projectArchive || routineDelete) return false;
  reply.code(403).send({
    error:
      "делегированная роль не удаляет объекты: архивирование разрешено, физическое удаление остаётся за владельцем",
  });
  return true;
}

/**
 * Resolves a bearer token to a userId. Accepts either:
 *  - a JWT issued by /api/auth/register or /api/auth/login (web frontend), or
 *  - a static users.api_token (AI agents / integraions).
 * Returns null if the token is missing/empty or matches neither.
 */
export function resolveUserIdFromToken(
  app: FastifyInstance,
  token: string | undefined | null,
): string | null {
  if (!token) return null;
  const resolved = resolveUserId(app, token);
  return resolved ? resolved.userId : null;
}

/** То же, что resolveUserIdFromToken, но с указанием, ЧЕМ именно вошедший.
 *  Нужно там, где важно различать способы входа: сокету `/ws` по этому
 *  признаку решает, закрывать ли соединение отзывом устройства (код 4401)
 *  или обычным закрытием. Всем остальным хватает userId — поэтому
 *  resolveUserIdFromToken остаётся прежним и ничего не меняет для
 *  существующих вызовов. */
export function resolveUserId(
  app: FastifyInstance,
  token: string | undefined | null,
): { userId: string; via: "jwt" | "api_token" | "device"; deviceId?: string } | null {
  if (!token) return null;

  try {
    const decoded = (app as any).jwt.verify(token) as { id: string; internalService?: string };
    if (decoded?.id) {
      // Служебная учётка («Система») снаружи не входит: её пропуск выписывает
      // сам сервер для планировщика (internalService='scheduler'). Любой
      // другой JWT под этом id — попытка выдать себя за системную автоматику.
      if (isServiceUser(decoded.id)) {
        return decoded.internalService === "scheduler"
          ? { userId: decoded.id, via: "jwt" }
          : null;
      }
      // Вход архивной учётки больше не действует (владелец 01.10.2026:
      // «Оркестратор Claude» из архива появился в карточке). api_token
      // ниже не трогаем: им ходят службы трекера.
      const row = db.prepare("SELECT archived FROM users WHERE id = ?").get(decoded.id) as
        | { archived: number | null }
        | undefined;
      return !row || row.archived ? null : { userId: decoded.id, via: "jwt" };
    }
  } catch {
    // Not a valid/current JWT — fall through and try it as an api_token.
  }

  // В базе лежит ОТПЕЧАТОК ключа, не сам ключ (см. hashApiToken в db.ts):
  // хэшируем предъявленный и ищем совпадение. Прямое сравнение оставлять
  // нельзя — тогда утёкший файл базы сразу давал бы доступ агента.
  const row = db
    .prepare(
      "SELECT id FROM users WHERE api_token = ? AND api_token IS NOT NULL AND api_token != ''",
    )
    .get(hashApiToken(token)) as { id: string } | undefined;
  if (row?.id) return { userId: row.id, via: "api_token" };

  // Токен устройства (привязка телефона по QR, карточка b5a16110). Третий и
  // последний способ входа: телефон снаружи ходит только им.
  //
  // Условие `revoked_at IS NULL` — не украшение, а весь смысл отзыва.
  // Проверка идёт на КАЖДЫЙ запрос и на каждый апгрейд сокета, поэтому
  // отзыв действует мгновенно и для офлайн-телефона тоже: тот узнает о нём
  // первым же своим запросом. Кэша прав нет — «замёрзшая» сессия с правами
  // невозможна by design.
  //
  // Таблицы devices может ещё не быть: task-intake.test.ts поднимает БД до
  // миграции 036, а 141 — позже. Без try/catch такая база роняла бы
  // авторизацию целиком (500 на каждом запросе с ключом). Отсутствующая
  // таблица означает ровно одно: устройства в этой базе ещё не заводились.
  if (devicesCheckSkipped(devicesTableMissing, devicesTableMissingSince, Date.now())) {
    return null;
  }
  try {
    const device = db
      .prepare(
        "SELECT id, user_id, last_seen_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL",
      )
      .get(hashApiToken(token)) as
      | { id: string; user_id: string; last_seen_at: string | null }
      | undefined;
    // Запрос прошёл — значит таблица на месте; память об ошибке снимаем.
    devicesTableMissing = false;
    devicesTableMissingSince = 0;
    if (!device) return null;
    touchDevice(device.id, device.last_seen_at);
    return { userId: device.user_id, via: "device", deviceId: device.id };
  } catch {
    // Таблицы нет — токена устройства тут быть не может. Проверяем один раз
    // на процесс, а не на каждый запрос: «нет таблицы» и «нет такой строки»
    // для авторизации одно и то же (входа нет).
    devicesTableMissing = true;
    devicesTableMissingSince = Date.now();
    return null;
  }
}

let devicesTableMissing = false;
let devicesTableMissingSince = 0;

/**
 * Отметка «когда устройство видели» пишется не на каждый запрос.
 *
 * Телефон с включённой локальной базой дёргает сервер десятками запросов в
 * минуту, а `last_seen_at` нужен в списке устройств, чтобы человек отличал
 * «работает» от «лежит сутки». Точность до секунды тут ничего не решает, а
 * лишняя запись на каждом запросе — это запись в БД на каждом запросе.
 * Минута — с запасом и всё же заметно реже.
 */
const DEVICE_TOUCH_INTERVAL_MS = 60_000;
function touchDevice(deviceId: string, lastSeenAt: string | null): void {
  const now = Date.now();
  const last = lastSeenAt ? Date.parse(lastSeenAt) : 0;
  if (last && now - last < DEVICE_TOUCH_INTERVAL_MS) return;
  db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(
    new Date(now).toISOString(),
    deviceId,
  );
}

function extractBearer(req: FastifyRequest): string | undefined {
  return req.headers.authorization?.replace(/^Bearer\s+/i, "");
}

/**
 * Запрос пришёл из домашней сети?
 *
 * Считаем домашними обычные приватные диапазоны и петлю. Заголовкам
 * X-Forwarded-For намеренно НЕ верим: их подделывает кто угодно, а здесь от
 * этой проверки зависит вход без пароля.
 */
function isLanRequest(req: FastifyRequest): boolean {
  const ip = (req.ip || "").replace(/^::ffff:/, "");
  return (
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip.startsWith("192.168.") ||
    ip.startsWith("10.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

/**
 * Запрос сделан из браузера, а не скриптом?
 *
 * Браузер шлёт `Sec-Fetch-*`. `curl`/`requests` — нет, пока специально не попросить.
 *
 * По адресу клиент от скрипта не отличить: iPhone в LAN и агент на .110
 * могут прийти с одной частной сети. Заголовки — разделитель.
 *
 * ⚠️ Что именно считаем признаком браузера (24.10.2026, аудит безопасности).
 * Раньше признаком считался ЛЮБОЙ из: `Sec-Fetch-*`, `Origin`/`Referer`,
 * `User-Agent: Mozilla/*`. Проверено на живом сервере: `curl -H 'User-Agent:
 * Mozilla/5.0'` получал 200 с полным списком задач владельца — то есть
 * «браузерность» проверялась одним заголовком, который подделывается одной
 * командой. Роль (она работает от пользователя `tfrole` и имеет bash)
 * получала полный доступ к API, включая DELETE, без всякого пароля.
 *
 * Теперь признак — ТОЛЬКО `Sec-Fetch-Site` + `Sec-Fetch-Mode` вместе.
 * Настоящий браузер шлёт всю тройку `Sec-Fetch-*` на каждый fetch/XHR;
 * скрипт без явной подделки не шлёт ничего. `Origin`/`Referer` и
 * `User-Agent` больше не признак: они подделываются тривиально и в
 * предыдущей версии давали обход.
 *
 * Нативное приложение (01.09.2026): у него нет ни Sec-Fetch-*, ни Origin,
 * а User-Agent — «TaskFlow/1.0 CFNetwork/... Darwin/...». Оно опознаётся
 * отдельной меткой `X-TaskFlow-Client: ios-native`.
 *
 * Смысл ограничения при этом сохраняется. Оно защищает не от подделки
 * заголовков, а от того, что скрипты агентов, живущих на этой же машине,
 * СЛУЧАЙНО ходили бы curl-ом под учёткой владельца (так 19.08.2026 её
 * руками были закрыты 27 шагов). У агента есть своя дверь, постоянный
 * api_token (AGENT-API.md, ключ в хранилище под `TASKFLOW_AGENT_TOKEN`),
 * и ходить он обязан ею: под ней он `type='ai'` со всеми вытекающими
 * запретами.
 */
function looksLikeBrowser(req: FastifyRequest): boolean {
  const h = req.headers;
  // Нативное приложение: см. выше. Метка ставится клиентом, а не сервером.
  if (String(h["x-taskflow-client"] || "") === "ios-native") return true;
  // Браузер: СЕК-FETCH в паре. Одного заголовка мало — иначе подделка
  // одной строкой в curl даёт доступ владельца (см. предупреждение выше).
  const site = h["sec-fetch-site"];
  const mode = h["sec-fetch-mode"];
  return Boolean(site) && Boolean(mode);
}

/**
 * Владелец трекера для входа без пароля из домашней сети.
 *
 * Требование владельца 19.08.2026: «в своей домашней сети не хочу постоянно
 * вбивать эти пароли». Включено флагом `TASKFLOW_LAN_NO_AUTH` — выключить
 * можно, не трогая код: убрать переменную и перезапустить сервер.
 *
 * Снаружи домашней сети (VPN-адрес, чужая подсеть) правило не действует, там
 * по-прежнему нужен токен.
 *
 * ⛔ И НИКОГДА — СКРИПТУ. Владелец 20.08.2026: «закрой мою учётку, как она
 * вообще открылась для вас… так же и другие агенты полезут через мои
 * учётки». Так и было: вход без пароля выдавал владельца любому запросу из
 * локальной сети, а агенты живут на этой же машине — то есть любой их
 * `curl` работал от имени владельца и проходил мимо всех запретов «агент не
 * закрывает шаги, агент не принимает задачи». Ими я 19.08.2026 и прошёл,
 * закрыв 27 шагов его руками.
 *
 * Поэтому послабление действует только для браузера. У агента есть своя
 * дверь — постоянный `api_token` (AGENT-API.md, ключ в хранилище под
 * `TASKFLOW_AGENT_TOKEN`), и ходить он обязан ею: под ней он `type='ai'`
 * со всеми вытекающими запретами.
 */
export function lanOwnerId(req: FastifyRequest): string | null {
  // ⛔ ТРАФИК РЕТРАНСЛЯТОРА — НИКОГДА (карточка b5a16110, документ решения
  // §4). Внешний телефон приходит к нам через туннель, который проксирует
  // nginx на .110:5181. Тот ставит заголовок X-TaskFlow-Relay и ВЫРЕЗАЕТ
  // входящие X-Forwarded-For/X-Real-IP, подделать которые снаружи нельзя.
  //
  // Проверка стоит ПЕРВОЙ строкой и до всего остального не случайно.
  // Ретранслятор подключается к нам локально (петля 127.0.0.1), поэтому
  // без этой строки его трафик прошёл бы isLanRequest() как домашний и
  // получил бы вход владельца БЕЗ ПАРОЛЯ — то есть тот, кто знает публичный
  // адрес VPS, получил бы полный доступ к трекеру.
  //
  // Почему безопасно подделать сам заголовок: подделать его можно только
  // тем, чтобы ПОТЕРЯТЬ свой доступ без пароля. Обратного пути нет — маркер
  // не добавляет прав, он их снимает. Поэтому конкретное значение неважно,
  // важно лишь наличие.
  if (req.headers["x-taskflow-relay"]) return null;

  if (!isLanRequest(req)) return null;
  // Прототип нового чата (NewChatTF): своя метка и свой флаг, чтобы не
  // включать домашний вход остальным клиентам. Домашний вход
  // (TASKFLOW_LAN_NO_AUTH) при этом остаётся в прежнем состоянии.
  if (String(req.headers["x-taskflow-client"] || "") === "newchat") {
    if (process.env.TASKFLOW_NEWCHAT_NO_AUTH !== "1") return null;
  } else {
    if (process.env.TASKFLOW_LAN_NO_AUTH !== "1") return null;
    if (!looksLikeBrowser(req)) return null;
  }
  const row = db
    .prepare(
      "SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1",
    )
    .get() as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Strict JWT-only auth. Used where an api_token must NOT be sufficient —
 * currently only the endpoint that issues/rotates the api_token itself, so a
 * leaked api_token can never be used to mint another one.
 */
export async function authMiddleware(req: FastifyRequest, reply: FastifyReply) {
  const token = extractBearer(req);
  if (!token) return reply.code(401).send({ error: "No token" });
  try {
    const decoded = (req.server as any).jwt.verify(token) as { id: string };
    (req as any).userId = decoded.id;
  } catch {
    reply.code(401).send({ error: "Invalid token" });
  }
}

/**
 * Auth accepting EITHER a JWT (web frontend) OR an Authorization: Bearer
 * <api_token> (agents). This is the auth used on all data routes.
 */
export async function authOrApiToken(req: FastifyRequest, reply: FastifyReply) {
  const token = extractBearer(req);
  const userId = token
    ? resolveUserIdFromToken(req.server as FastifyInstance, token)
    : null;
  if (userId) {
    if (deleteForbidden(req, reply, userId)) return reply;
    (req as any).userId = userId;
    // Отпечаток активности (29.08.2026, задача 31f2759e): на каждый запрос
    // агента обновляем «когда видели» и «что делает». Используется в
    // GET /api/agents (online/last_action) и в WS-событиях активности.
    // Не бросает — упавший отпечаток не должен ронять авторизацию.
    touchActive(userId, req.method, req.url);
    return;
  }
  // Токена нет или он протух — из домашней сети пускаем владельцем, но
  // только если это браузер (см. lanOwnerId): скрипту эта дверь закрыта.
  const owner = lanOwnerId(req);
  if (owner) {
    if (deleteForbidden(req, reply, owner)) return reply;
    (req as any).userId = owner;
    return;
  }
  // Отозванное устройство — ОТДЕЛЬНЫМ текстом, а не общим «Invalid token».
  // Телефон после отзыва должен уйти на экран привязки (стереть токен из
  // Keychain и показать «отсканируйте QR заново»), а не бесконечно
  // повторять вход с токеном, который заведомо больше не работает
  // (документ решения §8, §11.4).
  if (token && isRevokedDeviceToken(token)) {
    return reply.code(401).send({ error: "device_revoked" });
  }
  return reply.code(401).send({
    error: token
      ? "Invalid token"
      : "нужен ключ: агент ходит своим api_token (Authorization: Bearer …), " +
        "вход без пароля из домашней сети работает только в браузере",
  });
}

/** Предъявленный токен принадлежит ОТОЗВАННОМУ устройству?
 *
 * Отдельный запрос по devices с точным попаданием: различать «токена нет»,
 * «токен чужой» и «устройство отозвали» можно только так. Вызывается
 * лишь на пути отказа — когда вход уже не состоялся (HTTP 401 и обработчик
 * `/ws`), поэтому лишний SELECT на успешном пути не стоит ничего.
 *
 * Экспортируется ради `/ws` (server/src/index.ts): там отказ тоже должен
 * называть отзыв своим именем, иначе телефон после отзыва решит, что
 * «сломался токен», и будет переподключаться до бесконечности (документ
 * решения §8, §10 п. 7, §11.2). */
export function isRevokedDeviceToken(token: string): boolean {
  if (devicesCheckSkipped(devicesTableMissing, devicesTableMissingSince, Date.now())) {
    return false;
  }
  try {
    const row = db
      .prepare("SELECT 1 AS hit FROM devices WHERE token_hash = ? AND revoked_at IS NOT NULL")
      .get(hashApiToken(token));
    devicesTableMissing = false;
    devicesTableMissingSince = 0;
    return !!row;
  } catch {
    devicesTableMissing = true;
    devicesTableMissingSince = Date.now();
    return false;
  }
}

export async function optionalAuth(req: FastifyRequest, _reply: FastifyReply) {
  const token = extractBearer(req);
  const userId = resolveUserIdFromToken(req.server as FastifyInstance, token);
  if (userId) (req as any).userId = userId;
  else {
    const owner = lanOwnerId(req);
    if (owner) (req as any).userId = owner;
  }
}

/** Скоупы, которые есть у токена, проходящего через preHandler. Сейчас
 *  поддерживается только один — runtime:auth (см. ownerOrApiToken). При
 *  появлении новых скоупов — расширять enum и проверки. */
export type ApiScope = "runtime:auth";

/** Токен с областью runtime:auth — единственный способ через API-ключ
 *  вызвать connectProvider / putRouting. Задаётся ENV
 *  TASKFLOW_RUNTIME_AUTH_TOKEN. Миграция БД не нужна (18.09.2026, спек:
 *  «Что не входит — миграция БД»). Если ENV не задан — ни один
 *  api_token не имеет runtime:auth, и доступ к connect остаётся только
 *  у owner/service. */
function runtimeAuthToken(): string | undefined {
  loadEnvFile();
  return process.env.TASKFLOW_RUNTIME_AUTH_TOKEN?.trim() || undefined;
}

/** Доступ к runtime-операциям (connectProvider, putRouting). Принимает:
 *  1) api_token из ENV TASKFLOW_RUNTIME_AUTH_TOKEN (scope runtime:auth);
 *  2) user с role ∈ (owner, service).
 *  Обычный api_token (из users.api_token) НЕ проходит. */
export async function ownerOrApiToken(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const token = extractBearer(req);

  // (1) Специальный api-token со scope runtime:auth. Читаем на запросе:
  // ensureJwtSecret() грузит .env после импорта модулей.
  const runtimeToken = runtimeAuthToken();
  if (runtimeToken && token && token === runtimeToken) {
    (req as any).apiTokenScopes = ["runtime:auth"] as ApiScope[];
    return;
  }

  // (2) User с ролью owner/service
  const userId = token
    ? resolveUserIdFromToken(req.server as FastifyInstance, token)
    : null;
  if (userId) {
    if (deleteForbidden(req, reply, userId)) return reply as unknown as void;
    const row = db
      .prepare("SELECT role FROM users WHERE id = ?")
      .get(userId) as { role: string | null } | undefined;
    const role = row?.role ?? "";
    if (role === "owner" || role === "service") {
      (req as any).userId = userId;
      touchActive(userId, req.method, req.url);
      return;
    }
    return reply.code(403).send({ error: "owner_or_service_required" });
  }

  // Из LAN owner тоже пускаем (как authOrApiToken), но только если
  // это браузер — скрипту эта дверь закрыта.
  const owner = lanOwnerId(req);
  if (owner) {
    const row = db
      .prepare("SELECT role FROM users WHERE id = ?")
      .get(owner) as { role: string | null } | undefined;
    if (row?.role === "owner") {
      if (deleteForbidden(req, reply, owner)) return reply as unknown as void;
      (req as any).userId = owner;
      return;
    }
  }
  return reply.code(401).send({
    error: token
      ? "Invalid token or missing runtime:auth scope"
      : "нужен ключ: owner/service или api_token со scope runtime:auth",
  });
}

/**
 * Метка сессии, которая физически делает запрос.
 *
 * Несколько сессий (и вообще несколько агентов) работают под ОДНОЙ учёткой
 * в трекере, поэтому «кто исполнитель» не отвечает на вопрос «кто именно
 * сейчас над этим работает». Раньше метку присылал только MCP-клиент, и
 * только в теле claim/state — то есть любой другой способ обращения
 * (curl из скрипта, чужой агент, сторонний инструмент) оставлял работу
 * без хозяина, и её подхватывал кто угодно.
 *
 * Владелец 20.08.2026: «система должна идентифицировать, кто создал и кто
 * работал по этой задаче или подзадаче, и реагировать исключительно на эту
 * сессию; другие сессии к этой задаче отношения не имеют».
 *
 * Заголовок — потому что он работает для ЛЮБОГО клиента и не зависит от
 * тела запроса. Тело (`session_id`) продолжает приниматься ради MCP,
 * который так делает с 18.08.2026.
 */
export function sessionOf(req: FastifyRequest): string | null {
  const h = req.headers["x-agent-session"];
  const fromHeader = Array.isArray(h) ? h[0] : h;
  const fromBody = (req.body as any)?.session_id;
  return (fromHeader || fromBody || null) as string | null;
}
