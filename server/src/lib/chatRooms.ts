import crypto from "node:crypto";
import {coordinationCardData} from "../runtime/chatCoordination.js";
import db, { withOwnerChatCreation, ownerChatCreationAllowed, ownerChatCreationActor } from "../db.js";

/**
 * Комнаты раздела «Чаты» (владелец 21.10.2026,
 * docs/2026-10-21-chats-rooms-and-sessions.md).
 *
 * Постоянные комнаты различаются по `chats.room_kind`, а не по составу:
 * - `personal` — владелец ↔ роль, одна на роль, не удаляется;
 * - `dm` — личка роль ↔ роль, одна на пару;
 * - `common` — Общая.
 * Служебные `wake` и `handoff` — это сессии, их личкой не считаем никогда.
 */

const SECRETARY_ID = "u-secretary";

function ownerId(): string | null {
  return (db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY id LIMIT 1").get() as { id: string } | undefined)?.id ?? null;
}

/** Включена ли роль в реестре `roles` — тот же источник, по которому строятся
 *  ROLE_NAMES и экран «Команда» (roleRouting.refreshRoles). Нет строки —
 *  роль считается действующей: до миграции 056 реестра ещё не было. */
function roleKeyEnabled(roleKey: string | null): boolean {
  if (!roleKey) return false;
  const row = db.prepare("SELECT enabled FROM roles WHERE key=?").get(roleKey) as { enabled: number } | undefined;
  return !row || row.enabled === 1;
}

/** Действующая роль: учётка не в архиве И роль не выключена владельцем. */
function activeRole(roleId: string): boolean {
  const row = db.prepare("SELECT role_key FROM users WHERE id=? AND type='ai' AND role_key IS NOT NULL AND COALESCE(archived,0)=0").get(roleId) as { role_key: string } | undefined;
  return !!row && roleKeyEnabled(row.role_key);
}

/** Личная комната выключенной роли: из рабочих списков убираем, но саму
 *  переписку и её историю не трогаем (владелец 15.11.2026). */
export function personalRoomOfDisabledRole(chatId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM chats c
      JOIN chat_members m ON m.chat_id=c.id
      JOIN users u ON u.id=m.member_id
     WHERE c.id=? AND c.room_kind='personal' AND u.type='ai' AND u.role_key IS NOT NULL
       AND COALESCE(u.archived,0)=0
       AND EXISTS(SELECT 1 FROM roles r WHERE r.key=u.role_key AND r.enabled=0) LIMIT 1`).get(chatId);
}

/** Архив личной комнаты не снимается вызовами роли или открытием её страницы. */
export function archivedPersonalRoomId(roleId: string): string | null {
  const row = db.prepare(`SELECT c.id FROM chats c WHERE c.room_kind='personal' AND c.archived_at IS NOT NULL
      AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=c.id AND member_id=?)
    ORDER BY c.archived_at DESC, c.id LIMIT 1`).get(roleId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Личная комната владельца с ролью: найти или завести. */
export function ensurePersonalRoom(roleId: string, requestedBy?: string): string | null {
  if (requestedBy) return withOwnerChatCreation(requestedBy, () => ensurePersonalRoom(roleId));
  const owner = ownerChatCreationActor() ?? ownerId();
  if (!owner || !activeRole(roleId)) return null;
  return db.transaction(() => {
    const existing = db.prepare(`SELECT c.id FROM chats c WHERE c.room_kind='personal' AND c.archived_at IS NULL AND c.closed_at IS NULL
        AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=c.id AND member_id=?)
      ORDER BY c.created_at, c.id LIMIT 1`).get(roleId) as { id: string } | undefined;
    if (existing) return existing.id;
    if (archivedPersonalRoomId(roleId)) return null;
    // Личная комната роли — системная, её заводит сервер (владелец
    // 29.11.2026): у каждой действующей роли должна быть своя переписка.
    // Прежняя проверка пропускала только вызовы внутри withOwnerChatCreation,
    // из-за чего комнаты остальных ролей не создавались вовсе.
    const id = roleId === SECRETARY_ID ? "chat-secretary" : "personal:" + roleId;
    // Триггер chats_owner_creation_guard пропускает вставку только внутри
    // withOwnerChatCreation — комната заводится от имени владельца.
    withOwnerChatCreation(owner, () => {
      db.prepare("INSERT OR IGNORE INTO chats(id,kind,created_by,room_kind) VALUES(?,'direct',?,'personal')").run(id, owner);
      db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(id, roleId);
      db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(id, owner);
    });
    db.prepare("UPDATE chats SET room_kind='personal',archived_at=NULL,closed_at=NULL WHERE id=? AND archived_at IS NULL").run(id);
    return id;
  })();
}

/** Личный чат роли без создания: снимок комнат только читает. */
export function personalRoomId(roleId: string): string | null {
  const row = db.prepare(`SELECT c.id FROM chats c WHERE c.room_kind='personal' AND c.archived_at IS NULL AND c.closed_at IS NULL
      AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=c.id AND member_id=?)
    ORDER BY c.created_at, c.id LIMIT 1`).get(roleId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** ОТКЛЮЧЕНО (канон 02.12.2026): «личных комнат ролей нет» — сессия живёт
 *  в треде, который выбрал владелец, а сервер больше не заводит роль по
 *  постоянной переписке на старте. Функция оставлена пустой, чтобы вызывающий
 *  код (`index.ts`) не менял сигнатуру; уже созданные personal-комнаты не
 *  архивируем и не удаляем — это данные владельца, судьбу решает он.
 *  Причина отключения: аудит 02.12.2026, п. 6 (10 personal + 3 dm живут,
 *  память команды c046136f: личные комнаты отменены). */
export function ensurePersonalRoomsForAllRoles(): string[] {
  return [];
}

/** Название сессии по первому сообщению (владелец 26.10.2026): первая
 * непустая строка без разметки, до 60 знаков с обрезкой по слову — как у
 * «Ветки». Пусто — `null`. */
export function autoTitleFromText(text: string): string | null {
  const line = text.split("\n").map((l) => l.replace(/[#*_`>~]+/g, "").replace(/\s+/g, " ").trim()).find(Boolean);
  if (!line) return null;
  if (line.length <= 60) return line;
  const cut = line.slice(0, 59);
  const space = cut.lastIndexOf(" ");
  return (space > 20 ? cut.slice(0, space) : cut).replace(/[\s,.;:—-]+$/, "") + "…";
}

/** Сессия без названия получает его от первого сообщения человека. Комнаты,
 * темы задач, проектные группы и ветки не трогаем: у них своё имя. */
export function autoTitleChat(chatId: string, text: string): void {
  const title = autoTitleFromText(text);
  if (!title) return;
  db.prepare(`UPDATE chats SET title=? WHERE id=? AND (title IS NULL OR title='') AND room_kind IS NULL
      AND task_id IS NULL AND project_id IS NULL AND parent_chat_id IS NULL AND branch_of_chat_id IS NULL
      AND (SELECT COUNT(*) FROM chat_messages m JOIN users u ON u.id=m.from_user_id
           WHERE m.chat_id=chats.id AND u.type!='ai' AND COALESCE(m.is_session_marker,0)=0)=1`).run(title, chatId);
}

/** Личка двух ролей: одна постоянная переписка на пару. */
export function ensureDirectRoom(a: string, b: string): string {
  return db.transaction(() => {
    const existing = db.prepare(`SELECT c.id FROM chats c WHERE c.room_kind='dm' AND c.archived_at IS NULL AND c.closed_at IS NULL
        AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=c.id AND member_id=?)
        AND EXISTS(SELECT 1 FROM chat_members WHERE chat_id=c.id AND member_id=?)
      ORDER BY c.created_at, c.id LIMIT 1`).get(a, b) as { id: string } | undefined;
    if (existing) {
      return existing.id;
    }
    // Владелец 29.11.2026: пара-тред ролей — системная переписка, как
    // почта. Её не «создают» участники: сервер заводит один постоянный
    // тред на пару ролей, участники — только роли.
    const id = "dm:" + crypto.createHash("sha256").update([a, b].sort().join(":")).digest("hex").slice(0, 20);
    const createdBy = (db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY created_at LIMIT 1").get() as { id?: string } | undefined)?.id;
    if (!createdBy) throw new Error("Нет владельца для создания треда ролей");
    const title = [a, b]
      .map((uid) => (db.prepare("SELECT name FROM users WHERE id=?").get(uid) as { name?: string } | undefined)?.name ?? uid)
      .join(" ↔ ");
    // Триггер базы требует, чтобы создание шло от имени владельца.
    withOwnerChatCreation(createdBy, () => {
      db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by,room_kind) VALUES(?,?,'direct',?,'dm')").run(id, title, createdBy);
      const member = db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)");
      member.run(id, a);
      member.run(id, b);
    });
    // Переписка продолжается в том же треде: закрытый тред открываем заново,
    // история остаётся (владелец 29.11.2026).
    db.prepare("UPDATE chats SET closed_at=NULL, archived_at=NULL, updated_at=datetime('now') WHERE id=?").run(id);
    return id;
  })();
}

export function isDirectRoom(chatId: string): boolean {
  return !!db.prepare("SELECT 1 FROM chats WHERE id=? AND room_kind='dm'").get(chatId);
}

type LastMessage = { text: string; created_at: string; from_user_id: string } | null;

/** Превью строки: без конверта роли и кода виджетов — функцию даёт маршрут. */
let preview: (text: string) => string = (text) => text;

function lastMessage(chatId: string): LastMessage {
  const row = (db.prepare(`SELECT text, created_at, from_user_id FROM chat_messages
      WHERE chat_id=? AND COALESCE(is_session_marker,0)=0 ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(chatId) as LastMessage) ?? null;
  return row ? { ...row, text: preview(row.text ?? "").slice(0, 200) } : null;
}

/** Идёт ли обмен в чате прямо сейчас: есть недоставленная или выполняемая
 *  доставка роли. Окна «15 минут после сообщения» больше нет (владелец
 *  21.10.2026): облачко гасится, как только разговор закончился. */
function isLive(chatId: string): boolean {
  return !!db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND status IN ('pending','picked') LIMIT 1").get(chatId);
}

/** Ход роли в комнате для строки списка (владелец 27.10.2026): роль сейчас отвечает здесь. */
export function roomTurn(chatId: string): { running: boolean; status: "working" | "done" | "waiting" | "blocked" | null } {
  const running = !!db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND status='picked' LIMIT 1").get(chatId);
  // Вопрос владельцу блокирует ход, только пока он свежий (владелец 05.12.2026:
  // «висит «Заблокировано» всю дорогу, это временный статус»). Свежий — тот,
  // после которого в комнате не было ни одного сообщения: ответ, новое
  // поручение или следующий ход снимают блокировку сами.
  const openQuestion = db
    .prepare(
      `SELECT 1 FROM chat_questions q
        WHERE q.chat_id = ? AND q.status = 'open'
          AND NOT EXISTS (SELECT 1 FROM chat_messages m
                           WHERE m.chat_id = q.chat_id AND m.created_at > q.created_at)
        LIMIT 1`,
    )
    .get(chatId);
  if (openQuestion) {
    return { running, status: "blocked" };
  }
  if (running) return { running, status: "working" };
  if (db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND status='pending' LIMIT 1").get(chatId)) {
    return { running, status: "waiting" };
  }
  const last = db.prepare(`SELECT m.stop_reason, m.partial, m.role_envelope_json, u.type
    FROM chat_messages m JOIN users u ON u.id=m.from_user_id
    WHERE m.chat_id=? AND COALESCE(m.is_session_marker,0)=0
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`).get(chatId) as
      { stop_reason: string | null; partial: number | null; role_envelope_json: string | null; type: string } | undefined;
  if (!last || last.type !== "ai") return { running, status: null };
  if (last.stop_reason || last.partial) return { running, status: null };
  try {
    const envelope = JSON.parse(last.role_envelope_json ?? "null");
    if (envelope?.needs_human === true) return { running, status: "blocked" };
    if (envelope?.ok === false) return { running, status: null };
  } catch { return { running, status: null }; }
  return { running, status: "done" };
}

/** Работает ли роль в этой комнате: чужие сессии не меняют её статус. */
function isWorking(roleId: string, chatId: string): boolean {
  return !!db.prepare("SELECT 1 FROM chat_message_queue WHERE role_id=? AND chat_id=? AND status='picked' LIMIT 1").get(roleId, chatId);
}

/**
 * Снимок панели «Комнаты»: Общая и личная комната каждой действующей роли
 * с её личками. `pair` — ключ пары для цвета облачка: одинаковый у обеих
 * ролей, поэтому клиент красит их одним цветом.
 */
export function roomsSnapshot(previewText?: (text: string) => string) {
  if (previewText) preview = previewText;
  // Внутренние роли (runtime pi) держат постоянную комнату всегда; внешние
  // агенты — только если владелец сам её завёл (21.10.2026: «внешние —
  // разовые, постоянные только у внутренних»). Выключенная роль
  // (roles.enabled=0) в каталог не попадает вовсе — ни в рабочие роли, ни в
  // кандидаты на запуск: её не предлагают запустить (владелец 15.11.2026).
  // История личной комнаты при этом остаётся в базе.
  const all = db.prepare(`SELECT u.id, u.name, u.role_key, u.avatar_color, u.avatar_url, u.initials,
        COALESCE(r.runtime, 'pi') <> 'pi' AS external,
        EXISTS(SELECT 1 FROM chats c JOIN chat_members m ON m.chat_id=c.id WHERE c.room_kind='personal' AND m.member_id=u.id) AS has_room
      FROM users u LEFT JOIN roles r ON r.key=u.role_key
     WHERE u.type='ai' AND u.role_key IS NOT NULL AND COALESCE(u.archived,0)=0
       AND COALESCE(r.enabled,1)=1
     ORDER BY CASE WHEN u.id=? THEN 0 ELSE 1 END, COALESCE(r.position, 999), u.name`).all(SECRETARY_ID) as Array<{ id: string; name: string; role_key: string; avatar_color: string | null; avatar_url: string | null; initials: string | null; external: number; has_room: number }>;
  const roles = all.filter((r) => !r.external || r.has_room).map(({ external: _e, has_room: _h, ...role }) => role);
  const externalCandidates = all.filter((r) => r.external && !r.has_room).map(({ external: _e, has_room: _h, ...role }) => role);
  const dms = db.prepare(`SELECT c.id, GROUP_CONCAT(m.member_id) AS members FROM chats c JOIN chat_members m ON m.chat_id=c.id
      WHERE c.room_kind='dm' AND c.closed_at IS NULL GROUP BY c.id`).all() as Array<{ id: string; members: string }>;
  const dmInfo = dms.map((d) => {
    const pair = d.members.split(",").sort();
    return { chat_id: d.id, members: pair, pair: pair.join(":"), live: isLive(d.id), turn: roomTurn(d.id), last_message: lastMessage(d.id) };
  });
  // Облачко отмечает только адресный обмен коллег: карточка разового
  // вызова субагента остаётся в истории, но ни один аватар не подсвечивает.
  const communications=(db.prepare(`SELECT m.id,m.chat_id,m.from_user_id,m.steps,q.from_user_id AS question_sender
    FROM chat_messages m LEFT JOIN chat_messages q ON q.id=json_extract(CASE WHEN json_valid(m.steps) THEN m.steps ELSE '{}' END,'$.coordination.question_id')
    WHERE m.message_type='system' AND json_valid(m.steps)
      AND json_extract(m.steps,'$.coordination.terminal')=0
      AND json_extract(m.steps,'$.coordination.call_kind')='role_message'`).all() as {id:string;chat_id:string;from_user_id:string;steps:string;question_sender:string|null}[])
    .flatMap(row=>{
      const c=coordinationCardData(row);if(!c||c.terminal)return [];
      const sender=row.question_sender??row.from_user_id;
      if(sender===c.recipient_id||!roles.some(r=>r.id===sender)||!roles.some(r=>r.id===c.recipient_id))return [];
      return [{message_id:row.id,members:[sender,c.recipient_id],pair:[sender,c.recipient_id].sort().join(":"),status:c.status}];
    });
  return {
    // Старые iOS-клиенты декодируют поле как обязательное; id комнаты больше нет.
    common: { chat_id: "", live: false, last_message: null },
    /** Внешние агенты без комнаты — пункт «Комната внешнего агента» в меню. */
    external_candidates: externalCandidates,
    roles: roles.map((role) => {
      const personal = personalRoomId(role.id);
      const mine = dmInfo.filter((d) => d.members.includes(role.id));
      return {
        ...role,
        communication_links: communications.filter(c=>c.members.includes(role.id)).map(c=>({message_id:c.message_id,peer_id:c.members.find(id=>id!==role.id)!,pair:c.pair,status:c.status})),
        personal_chat_id: personal,
        personal_turn: personal ? roomTurn(personal) : null,
        working: personal ? isWorking(role.id, personal) : false,
        last_message: personal ? lastMessage(personal) : null,
        dms: mine.map((d) => ({
          chat_id: d.chat_id,
          peer_id: d.members.find((m) => m !== role.id) ?? null,
          pair: d.pair,
          live: d.live,
          turn: d.turn,
          last_message: d.last_message,
        })).sort((x, y) => (y.last_message?.created_at ?? "").localeCompare(x.last_message?.created_at ?? "")),
      };
    }),
  };
}
