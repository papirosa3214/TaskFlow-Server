import crypto from "node:crypto";
import type { Database } from "better-sqlite3";

/**
 * Одноразовый секретный ввод в чате (10.12.2026).
 *
 * Зачем отдельная таблица, а не integration_actions: там поля формы лежат
 * открытым JSON и их видно в карточке/журнале. Здесь значение секрета в базе
 * НЕ ХРАНИТСЯ никогда — таблица держит только метаданные запроса (что
 * спросить, кому, до какого времени и как доставить). Значение живёт в
 * памяти процесса между разбором тела запроса и передачей защищённому
 * обработчику (broker / bw), после чего затирается.
 *
 * Границы честные: системный администратор сервера и владелец машины при
 * желании могут перехватить процесс. Обещаем не «недоступно никому», а
 * «не попадает в сообщения, модель, журналы, БД и историю».
 */
export type SingleSecretSink =
  | { kind: "broker_secret"; secret_id: string; name: string; origin: string }
  | { kind: "bitwarden_login"; email: string; server: "EU" | "US" }
  | { kind: "bitwarden_unlock" };

export type SecretField = { id: string; label: string; sink: SingleSecretSink };
export type SecretSink = SingleSecretSink | { kind: "fields"; fields: SecretField[] };
export function secretFields(sink: SecretSink, label: string) {
  return sink.kind === "fields"
    ? sink.fields.map(({id, label}) => ({id, label, kind: "password" as const}))
    : [{id: "value", label, kind: "password" as const}];
}
export function validSecretValues(sink: SecretSink, values: unknown): values is Record<string, string> {
  if (!values || typeof values !== "object" || Array.isArray(values)) return false;
  const fields = sink.kind === "fields" ? sink.fields : [{id:"value"}];
  const record = values as Record<string, unknown>;
  return Object.keys(record).length === fields.length && fields.every(f =>
    Object.hasOwn(record, f.id) && typeof record[f.id] === "string"
      && (record[f.id] as string).length > 0 && (record[f.id] as string).length <= 4096);
}

export type SecretRequest = {
  id: string;
  ownerId: string;
  chatId: string;
  purpose: string;
  label: string;
  sink: SecretSink;
  state: "pending" | "used" | "expired" | "failed";
  createdAt: string;
  expiresAt: string;
  result: string | null;
};

type Row = {
  id: string; owner_id: string; chat_id: string; purpose: string; label: string;
  sink: string; state: SecretRequest["state"]; created_at: string; expires_at: string; result: string | null;
};

export const SECRET_INPUT_SCHEMA = `
CREATE TABLE IF NOT EXISTS secret_input_requests (
 id TEXT PRIMARY KEY,
 owner_id TEXT NOT NULL,
 chat_id TEXT NOT NULL,
 purpose TEXT NOT NULL,
 label TEXT NOT NULL,
 sink TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','used','expired','failed')),
 created_at TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 used_at TEXT,
 result TEXT
);
CREATE INDEX IF NOT EXISTS idx_secret_input_chat ON secret_input_requests(owner_id, chat_id, created_at);
`;

const ID = /^[a-f0-9]{32}$/;
const MAX_TTL_MS = 15 * 60 * 1000;

function fromRow(row: Row): SecretRequest {
  return {
    id: row.id, ownerId: row.owner_id, chatId: row.chat_id, purpose: row.purpose,
    label: row.label, sink: JSON.parse(row.sink) as SecretSink, state: row.state,
    createdAt: row.created_at, expiresAt: row.expires_at, result: row.result,
  };
}

export function createSecretInputStore(database: Database, now: () => number = Date.now) {
  const get = (id: string): SecretRequest | undefined => {
    if (!ID.test(id)) return undefined;
    const row = database.prepare("SELECT * FROM secret_input_requests WHERE id=?").get(id) as Row | undefined;
    if (!row) return undefined;
    const request = fromRow(row);
    if (request.state === "pending" && Date.parse(request.expiresAt) <= now()) {
      database.prepare("UPDATE secret_input_requests SET state='expired' WHERE id=? AND state='pending'").run(id);
      request.state = "expired";
    }
    return request;
  };

  return {
    /** Завести запрос: возвращается ТОЛЬКО идентификатор и срок. */
    create(input: { ownerId: string; chatId: string; purpose: string; label: string; sink: SecretSink; ttlMs?: number }): SecretRequest {
      if (input.sink.kind === "fields") {
        const fields = input.sink.fields;
        if (!Array.isArray(fields) || fields.length < 1 || fields.length > 6
          || new Set(fields.map(f => f.id)).size !== fields.length
          || fields.some(f => !/^[a-z][a-z0-9_]{0,39}$/.test(f.id)
            || !f.label?.trim() || f.label.length > 120
            || !["broker_secret", "bitwarden_login", "bitwarden_unlock"].includes(f.sink?.kind)))
          throw new Error("Неверная схема защищённых полей");
      }
      const id = crypto.randomBytes(16).toString("hex");
      const createdAt = new Date(now()).toISOString();
      const expiresAt = new Date(now() + Math.min(Math.max(input.ttlMs ?? 10 * 60 * 1000, 60_000), MAX_TTL_MS)).toISOString();
      database.prepare(
        `INSERT INTO secret_input_requests(id,owner_id,chat_id,purpose,label,sink,state,created_at,expires_at)
         VALUES(?,?,?,?,?,?,'pending',?,?)`,
      ).run(id, input.ownerId, input.chatId, input.purpose, input.label, JSON.stringify(input.sink), createdAt, expiresAt);
      return {
        id, ownerId: input.ownerId, chatId: input.chatId, purpose: input.purpose,
        label: input.label, sink: input.sink, state: "pending", createdAt, expiresAt, result: null,
      };
    },

    get,

    /**
     * Занять запрос ровно один раз. Условный UPDATE — единственная защита от
     * двух одновременных отправок: выигрывает та, что перевела pending→used.
     */
    claim(id: string): SecretRequest | null {
      const request = get(id);
      if (!request || request.state !== "pending") return null;
      const changed = database.prepare(
        "UPDATE secret_input_requests SET state='used', result='processing', used_at=? WHERE id=? AND state='pending'",
      ).run(new Date(now()).toISOString(), id).changes;
      if (changed !== 1) return null;
      return { ...request, state: "used", result:"processing" };
    },

    /** New envelope, never reuse submitted values. One replacement per rejected request. */
    retry(id: string): SecretRequest | null {
      return database.transaction(() => {
        const request = get(id);
        if (!request || request.state !== "failed" || request.result !== "retry_safe") return null;
        const changed = database.prepare("UPDATE secret_input_requests SET result='retry_replaced' WHERE id=? AND state='failed' AND result='retry_safe'").run(id).changes;
        if (changed !== 1) return null;
        return this.create({ownerId:request.ownerId,chatId:request.chatId,purpose:request.purpose,label:request.label,sink:request.sink});
      })();
    },

    finish(id: string, state: "used" | "failed", result: string): void {
      database.prepare("UPDATE secret_input_requests SET state=?, result=? WHERE id=?").run(state, result, id);
    },
  };
}

export type SecretInputStore = ReturnType<typeof createSecretInputStore>;
