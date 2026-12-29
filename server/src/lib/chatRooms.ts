import crypto from "node:crypto";
import {coordinationCardData} from "../runtime/chatCoordination.js";
import db, { withOwnerChatCreation } from "../db.js";

/** Тред определяется ID; участники могут работать в нескольких тредах. */
const SECRETARY_ID = "u-secretary";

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

/** Новый обычный тред, без поиска постоянной комнаты пары. */
export function createRoleThread(a: string, b: string, parentChatId?: string): string {
  return db.transaction(() => {
    const owner = (db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY created_at LIMIT 1").get() as {id:string}|undefined)?.id;
    if (!owner) throw new Error("Нет владельца для создания треда");
    if (parentChatId && !db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(parentChatId,a))
      throw new Error("Отправитель не участвует в исходном треде");
    const id = crypto.randomUUID();
    withOwnerChatCreation(owner, () => {
      db.prepare("INSERT INTO chats(id,kind,created_by,parent_chat_id,branch_of_chat_id,call_role_id,call_state) VALUES(?,'direct',?,?,?,?,?)")
        .run(id,owner,parentChatId??null,parentChatId??null,parentChatId?b:null,parentChatId?"open":null);
      const add=db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)");
      add.run(id,a); if (a!==b) add.run(id,b);
    });
    return id;
  })();
}

/** Владелец сохраняет чтение обмена ролей; остальные — только участники. */
export function isRoleOnlyThread(chatId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM chats c WHERE c.id=?
    AND (SELECT COUNT(*) FROM chat_members WHERE chat_id=c.id)=2
    AND NOT EXISTS(SELECT 1 FROM chat_members m JOIN users u ON u.id=m.member_id
      WHERE m.chat_id=c.id AND COALESCE(u.type,'')!='ai')`).get(chatId);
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

/** Каталог действующих участников и их адресных обращений, без комнат по роли. */
export function roomsSnapshot(_previewText?: (text: string) => string) {
  const all = db.prepare(`SELECT u.id, u.name, u.role_key, u.avatar_color, u.avatar_url, u.initials
      FROM users u LEFT JOIN roles r ON r.key=u.role_key
     WHERE u.type='ai' AND u.role_key IS NOT NULL AND COALESCE(u.archived,0)=0
       AND COALESCE(r.enabled,1)=1
     ORDER BY CASE WHEN u.id=? THEN 0 ELSE 1 END, COALESCE(r.position, 999), u.name`).all(SECRETARY_ID) as Array<{ id: string; name: string; role_key: string; avatar_color: string | null; avatar_url: string | null; initials: string | null }>;
  const roles = all;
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
    // Совместимость с прежними читателями: отдельного списка «без комнаты» нет.
    external_candidates: [],
    roles: roles.map((role) => ({
      ...role,
      // Deprecated DTO projection for installed iOS clients. No room lookup.
      personal_chat_id: null,
      personal_turn: null,
      working: false,
      last_message: null,
      dms: [],
      communication_links: communications.filter(c=>c.members.includes(role.id)).map(c=>({message_id:c.message_id,peer_id:c.members.find(id=>id!==role.id)!,pair:c.pair,status:c.status})),
    })),
  };
}
