import { secretFields, validSecretValues } from "../lib/secretInputStore.js";
// Одноразовый секретный ввод в чате TaskFlow (10.12.2026).
//
// Зачем: владелец должен ввести мастер-пароль/API-ключ прямо в чате, но
// значение не имеет права попасть в сообщения, модель, журналы, БД действий и
// историю переписки. Поэтому форма в чате привязана к запросу-«конверту»:
// сервер заранее знает, ЧТО спросить, КОМУ доставить и ДО КОКОГО времени,
// а телефон присылает только значение сюда, на отдельный маршрут.
//
// Что здесь жёстко:
//   - только владелец (не api_token — роли не должны уметь вводить секреты);
//   - запрос привязан к ownerId И chatId: чужой чат и чужой владелец получают 403;
//   - одинарное использование (claim переводит pending→used атомарно);
//   - TTL (по умолчанию 10 минут, максимум 15);
//   - тела запросов не журналируются (см. bodyLimit и отсутствие log в маршруте);
//   - ответ не содержит значения и не кэшируется.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import db from "../db.js";
import { broadcast } from "../ws.js";
import { authOrApiToken, resolveUserId } from "../auth.js";
import { isOwner } from "../access.js";
import { createSecretInputStore } from "../lib/secretInputStore.js";
import { deliverSecret, brokerBatchCommitted, confirmedBitwardenLogin } from "../lib/secretInputSink.js";

const store = createSecretInputStore(db);

function notifyPendingSecretInputsChanged(ownerId: string, chatId: string) {
  // Пустой сигнал только владельцу. Поля и разрешения остаются в GET.
  broadcast(ownerId, { type: "chat:secret_inputs_changed", chat_id: chatId });
}


/** Поля формы, которые видит телефон. Значения секрета здесь нет и быть не может. */
function describe(request: ReturnType<typeof store.get>) {
  if (!request) return null;
  return {
    id: request.id,
    title: request.label,
    purpose: request.purpose,
    expires_at: request.expiresAt,
    state: request.state === "used" && request.result === "processing" ? "processing" : request.state,
    requires_save_confirmation: request.sink.kind === "broker_secret" || request.sink.kind === "fields",
    can_retry: request.state === "failed" && request.result === "retry_safe",
    // Никаких полей значения: телефон рисует одно защищённое поле ввода.
    fields: secretFields(request.sink, request.label),
    field: { kind: "password", label: request.label, submit: "Передать защищённо" },
    note: "Значение не попадает в сообщения, модель и журналы. Ввод одноразовый и привязан к этому чату.",
  };
}

function ownerCanUse(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply): boolean {
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  // Роли ходят api_token: ввод секрета им закрыт, даже если id совпал с владельцем.
  if (token && resolveUserId(app, token)?.via === "api_token") {
    reply.code(403).send({ error: "Ввод секрета доступен только владельцу" });
    return false;
  }
  if (!isOwner((req as any).userId)) {
    reply.code(403).send({ error: "Ввод секрета доступен только владельцу" });
    return false;
  }
  return true;
}

function boundToChat(ownerId: string, chatId: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM users u JOIN chat_members cm ON cm.member_id=u.id JOIN chats c ON c.id=cm.chat_id
     WHERE u.id=? AND u.role='owner' AND c.id=?`,
  ).get(ownerId, chatId);
}

export function registerSecretInputRoutes(app: FastifyInstance): void {
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.url?.includes("/secret-inputs")) reply.header("cache-control", "no-store");
    return payload;
  });

  app.get<{ Params: { chatId: string } }>(
    "/api/threads/:chatId/secret-inputs",
    { preHandler: authOrApiToken },
    async (req, reply) => {
      if (!ownerCanUse(app, req, reply)) return;
      const userId = (req as any).userId as string;
      if (!boundToChat(userId, req.params.chatId)) return reply.code(403).send({error:"Действие недоступно"});
      const rows = db.prepare("SELECT id FROM secret_input_requests WHERE owner_id=? AND chat_id=? AND state='pending' ORDER BY created_at DESC LIMIT 20")
        .all(userId, req.params.chatId) as {id:string}[];
      return {requests:rows.map(row=>store.get(row.id)).filter(request=>request?.state === "pending").map(describe)};
    },
  );

  app.get<{ Params: { chatId: string; id: string } }>(
    "/api/threads/:chatId/secret-inputs/:id",
    { preHandler: authOrApiToken },
    async (req, reply) => {
      if (!ownerCanUse(app, req, reply)) return;
      const userId = (req as any).userId as string;
      if (!boundToChat(userId, req.params.chatId)) return reply.code(403).send({ error: "Действие недоступно" });
      const request = store.get(req.params.id);
      if (!request || request.ownerId !== userId || request.chatId !== req.params.chatId) {
        return reply.code(404).send({ error: "Запрос секрета не найден" });
      }
      if (((request.state === "failed" && request.result === "outcome_unknown") || (request.state === "used" && request.result === "processing")) &&
          (request.sink.kind === "broker_secret" || request.sink.kind === "fields") &&
          await brokerBatchCommitted(request.id) === true) {
        store.finish(request.id,"used","Сохранение подтверждено квитанцией операции.");
        return describe(store.get(request.id));
      }
      if (((request.state === "failed" && request.result === "outcome_unknown") ||
           (request.state === "used" && request.result === "processing")) &&
          await confirmedBitwardenLogin(request.sink)) {
        store.finish(request.id, "used", "Вход в учётную запись Bitwarden подтверждён; разблокировка проверяется отдельно.");
        return describe(store.get(request.id));
      }
      return describe(request);
    },
  );

  app.post<{ Params: { chatId: string; id: string } }>(
    "/api/threads/:chatId/secret-inputs/:id/retry",
    { preHandler: authOrApiToken },
    async (req, reply) => {
      if (!ownerCanUse(app, req, reply)) return;
      const userId = (req as any).userId as string;
      if (!boundToChat(userId, req.params.chatId)) return reply.code(403).send({error:"Действие недоступно"});
      const request = store.get(req.params.id);
      if (!request || request.ownerId !== userId || request.chatId !== req.params.chatId)
        return reply.code(404).send({error:"Запрос секрета не найден"});
      const replacement = store.retry(request.id);
      if (!replacement) return reply.code(409).send({error:"Повтор запрещён: исход операции не подтверждён или запрос уже заменён"});
      notifyPendingSecretInputsChanged(userId, req.params.chatId);
      return describe(replacement);
    },
  );

  app.post<{ Params: { chatId: string; id: string }; Body: { value?: unknown; values?: unknown } }>(
    "/api/threads/:chatId/secret-inputs/:id/submit",
    { preHandler: authOrApiToken, bodyLimit: 65_536 },
    async (req, reply) => {
      if (!ownerCanUse(app, req, reply)) return;
      const userId = (req as any).userId as string;
      if (!boundToChat(userId, req.params.chatId)) return reply.code(403).send({ error: "Действие недоступно" });
      const request = store.get(req.params.id);
      if (!request || request.ownerId !== userId || request.chatId !== req.params.chatId) {
        return reply.code(404).send({ error: "Запрос секрета не найден" });
      }
      if (request.state === "used") return reply.code(409).send({ error: "Значение уже принято" });
      if (request.state === "expired") return reply.code(410).send({ error: "Время ввода истекло" });
      if (request.state !== "pending") return reply.code(409).send({ error: "Запрос больше не активен" });

      const values = request.sink.kind === "fields" ? req.body?.values : {value:req.body?.value};
      if (!validSecretValues(request.sink, values))
        return reply.code(422).send({error:"Заполните все запрошенные поля без дополнительных значений"});
      const value = request.sink.kind === "fields" ? JSON.stringify(values) : values.value;
      const confirmed = (req.body as any)?.confirm_save === true;
      if ((request.sink.kind === "broker_secret" || request.sink.kind === "fields") && !confirmed)
        return reply.code(422).send({error:"Подтвердите постоянное сохранение; прежние записи могут быть заменены"});
      // Do not retain the parsed request body while dispatching.
      req.body = {};
      const claimed = store.claim(req.params.id);
      if (!claimed) return reply.code(409).send({ error: "Значение уже принято" });
      notifyPendingSecretInputsChanged(userId, req.params.chatId);

      const buffer = Buffer.from(value, "utf8");
      let outcome: Awaited<ReturnType<typeof deliverSecret>>;
      try { outcome = await deliverSecret(claimed.sink, buffer, {id:claimed.id,confirmed}); }
      catch {
        store.finish(claimed.id, "failed", "outcome_unknown");
        return reply.code(503).send({error:"Исход операции неизвестен; повтор запрещён до проверки",can_retry:false});
      } finally { buffer.fill(0); }
      store.finish(claimed.id, outcome.ok ? "used" : "failed", outcome.ok ? outcome.summary : outcome.retrySafe ? "retry_safe" : "outcome_unknown");
      reply.header("cache-control", "no-store");
      if (!outcome.ok) return reply.code(422).send({ error: outcome.error, can_retry:outcome.retrySafe === true });
      return { ok: true, state: "used", summary: outcome.summary };
    },
  );
}

/** Завести запрос секрета из инструмента роли: значение здесь не участвует. */
export function createSecretInputRequest(input: {
  ownerId: string; chatId: string; purpose: string; label: string;
  sink: Parameters<typeof store.create>[0]["sink"];
}) {
  const request = store.create(input);
  notifyPendingSecretInputsChanged(input.ownerId, input.chatId);
  return request;
}
