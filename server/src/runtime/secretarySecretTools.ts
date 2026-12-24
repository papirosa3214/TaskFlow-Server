import { Type } from "typebox";
import db from "../db.js";
import { brokerBatchCommitted, confirmedBitwardenLogin } from "../lib/secretInputSink.js";
import { createSecretInputRequest } from "../routes/secret-inputs.js";
import { createSecretInputStore, type SecretSink } from "../lib/secretInputStore.js";

/**
 * Одноразовый секретный ввод для Помощника владельца (10.12.2026).
 *
 * Инструмент НЕ принимает и НЕ возвращает значения секрета. Он только заводит
 * на сервере конверт запроса (что, кому и до какого времени) и отдаёт роли
 * метаданные запроса для нативной пилюли ввода. Значение владелец вводит в защищённом
 * поле на телефоне; оно уходит напрямую в маршрут `/secret-inputs` и дальше —
 * в защищённый обработчик (брокер секретов или `bw`), минуя сообщения, модель,
 * журналы и базу действий.
 */

type Factory = (name: string, description: string, parameters: any, run: (p: any) => Promise<unknown>) => any;

const SINK_KINDS = ["broker_secret", "bitwarden_login", "bitwarden_unlock"] as const;

export function secretarySecretTools(T: Factory, chatContext?: { chatId: string; messageId: string }) {
  const ownerId = (): string | null => {
    const row = db.prepare("SELECT id FROM users WHERE role='owner' ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
    return row?.id ?? null;
  };

  return [
    T("taskflow_secret_status", "Безопасный статус запроса секрета текущего чата и сверка неизвестного исхода. Не возвращает значения; не повторяет передачу.",
      Type.Object({ secret_request_id: Type.String({ pattern: "^[a-f0-9]{32}$" }) }),
      async (p: any) => {
        const owner = ownerId();
        if (!owner || !chatContext?.chatId) throw new Error("Нет контекста владельца и чата");
        const store = createSecretInputStore(db);
        let request = store.get(p.secret_request_id);
        if (!request || request.ownerId !== owner || request.chatId !== chatContext.chatId)
          throw new Error("Запрос не найден в текущем чате");
        const uncertain = (request.state === "failed" && request.result === "outcome_unknown") ||
          (request.state === "used" && request.result === "processing");
        if (uncertain) {
          const confirmed = request.sink.kind === "bitwarden_login"
            ? await confirmedBitwardenLogin(request.sink)
            : (request.sink.kind === "broker_secret" || request.sink.kind === "fields") &&
              await brokerBatchCommitted(request.id) === true;
          if (confirmed) {
            store.finish(request.id, "used", "Исход подтверждён проверкой состояния.");
            request = store.get(request.id)!;
          }
        }
        return { request_id: request.id, state: request.state,
          processing: request.result === "processing",
          outcome_unknown: request.result === "outcome_unknown",
          can_retry: request.state === "failed" && request.result === "retry_safe" };
      }),
    T(
      "taskflow_secret_request",
      "Секрет: открыть владельцу ОДНОРАЗОВОЕ защищённое поле ввода прямо в чате (например мастер-пароль Bitwarden или API-ключ для хранилища секретов). " +
        "Значение вводит владелец на телефоне и оно уходит прямо защищённому обработчику — не в сообщения, не тебе и не в журналы. " +
        "Ты НЕ получишь и НЕ должен просить само значение. Результат содержит secret_request_id. Запрос автоматически доступен в нативной пилюле внизу чата. Не выводи secret_form или отдельную форму в сообщение; предложи открыть пилюлю. " +
        "Поля sink_kind: broker_secret (положить ключ в хранилище), bitwarden_login, bitwarden_unlock. Для broker_secret обязательны secret_id и origin.",
      Type.Object({
        fields: Type.Optional(Type.Array(Type.Object({
          id: Type.String(), label: Type.String(), secret_id: Type.String(), name: Type.Optional(Type.String()), origin: Type.String(),
        }), {minItems:1,maxItems:6,description:"Несколько секретов для сохранения в брокере: только метаданные, никогда не значения. Постоянное сохранение должно быть согласовано владельцем."})),
        purpose: Type.String({ description: "Зачем секрет: одна фраза для владельца" }),
        label: Type.String({ description: "Подпись поля ввода (что именно вводить)" }),
        sink_kind: Type.Union(SINK_KINDS.map((k) => Type.Literal(k)) as any),
        secret_id: Type.Optional(Type.String({ description: "Только для broker_secret: идентификатор секрета в хранилище" })),
        name: Type.Optional(Type.String({ description: "Только для broker_secret: человекочитаемое имя" })),
        origin: Type.Optional(Type.String({ description: "Только для broker_secret: домен назначения" })),
        email: Type.Optional(Type.String({ description: "Только для bitwarden_login: адрес учётной записи" })),
        server: Type.Optional(Type.Union([Type.Literal("EU"), Type.Literal("US")], { description: "Облако Bitwarden" })),
        ttl_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 15, description: "Срок жизни поля, минут (по умолчанию 10)" })),
      }),
      async (p: any) => {
        const owner = ownerId();
        if (!owner) return { ошибка: "Владелец не найден" };
        if (!chatContext?.chatId) return { ошибка: "Секретный ввод доступен только в чате владельца, не в задаче" };
        const secretId = typeof p.secret_id === "string" ? p.secret_id.trim() : "";
        const origin = typeof p.origin === "string" ? p.origin.trim() : "";
        if (p.sink_kind === "broker_secret" && p.fields === undefined && (!secretId || !origin)) {
          return { ошибка: "Для broker_secret нужны secret_id и origin" };
        }
        if (p.sink_kind === "bitwarden_login" && !String(p.email ?? "").trim()) {
          return { ошибка: "Для bitwarden_login нужен email" };
        }
        let sink: SecretSink;
        if (p.sink_kind === "broker_secret") {
          sink = { kind: "broker_secret", secret_id: secretId, name: String(p.name ?? secretId), origin };
        } else if (p.sink_kind === "bitwarden_login") {
          sink = { kind: "bitwarden_login", email: String(p.email).trim(), server: p.server === "US" ? "US" : "EU" };
        } else {
          sink = { kind: "bitwarden_unlock" };
        }
        if (p.fields !== undefined) {
          if (p.sink_kind !== "broker_secret") return {ошибка:"Многополевая форма сейчас поддерживает только брокер"};
          if (!Array.isArray(p.fields) || p.fields.some((f:any) =>
            !/^[a-zA-Z0-9_.:-]{1,128}$/.test(f.secret_id) || !f.origin?.trim()))
            return {ошибка:"У каждого поля нужны безопасный идентификатор и домен назначения"};
          sink = {kind:"fields",fields:p.fields.map((f:any)=>({id:f.id,label:f.label,
            sink:{kind:"broker_secret",secret_id:f.secret_id,name:f.name ?? f.secret_id,origin:f.origin}}))};
        }
        const request = createSecretInputRequest({
          ownerId: owner,
          chatId: chatContext.chatId,
          purpose: String(p.purpose ?? "").slice(0, 200),
          label: String(p.label ?? "Секрет").slice(0, 120),
          sink,
        });
        return {
          secret_request_id: request.id,
          expires_at: request.expiresAt,
          how: "Запрос доступен в нативной пилюле ввода секрета внизу чата. Не рисуй secret_form или другую форму в сообщении; попроси открыть пилюлю. Значение владелец вводит только там.",
        };
      },
    ),
  ];
}
