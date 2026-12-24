/**
 * Трассировка ходов роли в Langfuse через OpenTelemetry (OTLP/HTTP, JSON).
 *
 * Владелец 07.12.2026: стенд Langfuse поднят, ходы и вызовы инструментов
 * должны быть видны в его UI. Своих зависимостей у нас нет: пакет
 * @opentelemetry/api в node_modules отсутствует, а для OTLP/HTTP достаточно
 * встроенного fetch с JSON-телом — так и сделано, без npm-установок.
 *
 * Правила (все держатся в этом файле):
 *  — выключено по умолчанию: без LANGFUSE_ENABLED=1 ни одного сетевого
 *    обращения не происходит, функция трейса возвращает null;
 *  — сбой экспорта не ломает ход: всё в try/catch + console.warn;
 *  — тексты промптов и ответов не уходят, если не задан
 *    LANGFUSE_CAPTURE_PROMPTS=1 (по умолчанию в Langfuse видны только
 *    имена, атрибуты и длительности).
 *
 * Формат: OTLP v1 JSON (resourceSpans → scopeSpans → spans), POST на
 * ${LANGFUSE_HOST}/api/public/otel/v1/traces, Basic-авторизация
 * base64(public:secret) — так Langfuse принимает телеметрию.
 */

import crypto from "node:crypto";

/** Что нужно знать ходу о трейсе: child-спаны и закрытие. */
export type TurnTrace = {
  /** Идентификатор трейса (hex, 32 символа) — он же виден в Langfuse. */
  traceId: string;
  /** Спан вызова инструмента: имя, исход, длительность. */
  tool(name: string, outcome: "ok" | "error", startedAt: number, extra?: Record<string, unknown>): void;
  /** Спан обращения к модели: модель, длительность, число токенов. */
  llm(input: { model?: string | null; startedAt: number; tokens?: number | null; ok?: boolean }): void;
  /** Дописать атрибуты корневого спана прямо по ходу (например, шаги плана). */
  attribute(key: string, value: string | number | boolean | null | undefined): void;
  /** Закрыть ход: длительность, исход, текст (если разрешено), отправка пакета. */
  end(input: { status: "ok" | "error"; text?: string; tokens?: number | null; error?: string | null }): Promise<void>;
};

type SpanData = {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  startMs: number;
  endMs: number;
  attributes: Record<string, string | number | boolean>;
  status: "ok" | "error";
  errorMessage?: string | null;
};

/** Читает настройки один раз на вызов: env меняется только при рестарте. */
function config(): { enabled: boolean; host: string; auth: string; capturePrompts: boolean } {
  const enabled = process.env.LANGFUSE_ENABLED === "1";
  const host = (process.env.LANGFUSE_HOST || "http://localhost:3031").replace(/\/+$/, "");
  const pk = process.env.LANGFUSE_PUBLIC_KEY || "";
  const sk = process.env.LANGFUSE_SECRET_KEY || "";
  return {
    enabled: enabled && Boolean(pk) && Boolean(sk),
    host,
    auth: `Basic ${Buffer.from(`${pk}:${sk}`).toString("base64")}`,
    capturePrompts: process.env.LANGFUSE_CAPTURE_PROMPTS === "1",
  };
}

/** Включена ли трассировка прямо сейчас (для дешёвой проверки в горячем пути). */
export function langfuseEnabled(): boolean {
  return config().enabled;
}

function hex(bytes: number): string {
  return crypto.randomBytes(bytes).toString("hex");
}

/** OTLP-атрибут: строка, число или булево; null/undefined не отправляются. */
function attr(key: string, value: unknown): { key: string; value: Record<string, unknown> } | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (typeof value === "number" && Number.isFinite(value)) return { key, value: { intValue: String(Math.round(value)) } };
  const text = String(value);
  if (!text) return null;
  return { key, value: { stringValue: text.slice(0, 2000) } };
}

function attributesOf(attributes: Record<string, unknown>) {
  return Object.entries(attributes)
    .map(([k, v]) => attr(k, v))
    .filter((a): a is NonNullable<typeof a> => a !== null);
}

/** Один спан OTLP (времена — наносекунды строкой, как требует спецификация). */
function otlpSpan(span: SpanData) {
  const startNs = String(span.startMs * 1_000_000);
  const endNs = String(Math.max(span.endMs, span.startMs) * 1_000_000);
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: 1, // SPAN_KIND_INTERNAL
    startTimeUnixNano: startNs,
    endTimeUnixNano: endNs,
    attributes: attributesOf(span.attributes),
    status: span.status === "error"
      ? { code: 2, message: (span.errorMessage ?? "error").slice(0, 500) }
      : { code: 1 },
  };
}

/** Отправка OTLP-пакета. Никогда не бросает: сбой только в console.warn. */
async function send(spans: SpanData[]): Promise<void> {
  if (!spans.length) return;
  const cfg = config();
  if (!cfg.enabled) return;
  try {
    const body = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: attributesOf({
              "service.name": "taskflow-server",
              "service.version": process.env.TASKFLOW_BUILD_SHA || "unknown",
              "deployment.environment": process.env.NODE_ENV || "production",
            }),
          },
          scopeSpans: [
            {
              scope: { name: "taskflow.chat.turn", version: "1" },
              spans: spans.map(otlpSpan),
            },
          ],
        },
      ],
    });
    const response = await fetch(`${cfg.host}/api/public/otel/v1/traces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: cfg.auth,
      },
      body,
      // Экспорт не должен держать ход: если стенд не отвечает, спан теряется.
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.warn(`[langfuse] экспорт отклонён ${response.status}: ${detail.slice(0, 300)}`);
    }
  } catch (error) {
    console.warn("[langfuse] экспорт не выполнен:", error instanceof Error ? error.message : String(error));
  }
}

/**
 * Открыть трейс хода. Возвращает null, когда трассировка выключена — тогда
 * ни один вызов ниже сетевых обращений не делает.
 */
export function startTurnTrace(input: {
  runId: string;
  chatId: string;
  role: string;
  model?: string | null;
  mode?: string | null;
  prompt?: string | null;
}): TurnTrace | null {
  const cfg = config();
  if (!cfg.enabled) return null;

  const traceId = hex(16);
  const rootId = hex(8);
  const startedAt = Date.now();
  const children: SpanData[] = [];
  const rootAttributes: Record<string, string | number | boolean> = {
    // Имена атрибутов — по конвенции Langfuse: input/output и observation-поля.
    "langfuse.trace.name": "chat.turn",
    "langfuse.observation.type": "generation",
    ...(input.model ? { "langfuse.observation.model.name": input.model } : {}),
    "taskflow.run_id": input.runId,
    "taskflow.chat_id": input.chatId,
    "taskflow.role": input.role,
    "taskflow.mode": input.mode ?? "work",
  };
  if (cfg.capturePrompts && input.prompt) {
    rootAttributes["langfuse.observation.input"] = input.prompt.slice(0, 8000);
  }
  let closed = false;

  return {
    traceId,
    tool(name, outcome, spanStart, extra) {
      try {
        children.push({
          traceId,
          spanId: hex(8),
          parentSpanId: rootId,
          name: `tool ${name}`,
          startMs: spanStart,
          endMs: Date.now(),
          attributes: {
            "langfuse.observation.type": "tool",
            "langfuse.observation.input": name,
            "tool.name": name,
            "tool.outcome": outcome,
            ...(extra ? Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== null && v !== undefined)) : {}),
          } as Record<string, string | number | boolean>,
          status: outcome === "ok" ? "ok" : "error",
        });
      } catch (error) {
        console.warn("[langfuse] спан инструмента не записан:", error instanceof Error ? error.message : String(error));
      }
    },
    llm({ model, startedAt: llmStart, tokens, ok }) {
      try {
        children.push({
          traceId,
          spanId: hex(8),
          parentSpanId: rootId,
          name: "llm",
          startMs: llmStart,
          endMs: Date.now(),
          attributes: {
            "langfuse.observation.type": "generation",
            "langfuse.observation.model.name": model ?? input.model ?? "unknown",
            ...(typeof tokens === "number" ? { "langfuse.observation.usage.total": tokens } : {}),
          },
          status: ok === false ? "error" : "ok",
        });
      } catch (error) {
        console.warn("[langfuse] спан модели не записан:", error instanceof Error ? error.message : String(error));
      }
    },
    attribute(key, value) {
      if (value === null || value === undefined) return;
      rootAttributes[key] = typeof value === "number" ? Math.round(value) : value;
    },
    async end({ status, text, tokens, error }) {
      if (closed) return;
      closed = true;
      try {
        const endMs = Date.now();
        rootAttributes["taskflow.status"] = status;
        rootAttributes["taskflow.duration_ms"] = endMs - startedAt;
        if (typeof tokens === "number") rootAttributes["langfuse.observation.usage.total"] = tokens;
        if (cfg.capturePrompts && text) {
          rootAttributes["langfuse.observation.output"] = text.slice(0, 8000);
        }
        const root: SpanData = {
          traceId,
          spanId: rootId,
          parentSpanId: null,
          name: "chat.turn",
          startMs: startedAt,
          endMs,
          attributes: rootAttributes,
          status,
          errorMessage: error ?? null,
        };
        await send([root, ...children]);
      } catch (catchError) {
        console.warn("[langfuse] трейс хода не закрыт:", catchError instanceof Error ? catchError.message : String(catchError));
      }
    },
  };
}

/**
 * Реестр открытых трейсов ходов: ключ — чат и роль.
 *
 * Нужен, чтобы обёртка вызовов инструментов (roleToolCatalog.ts) находила
 * трейс своего хода без протаскивания объекта через полтора десятка
 * вызовов. Ключ «чат + роль» тот же, что у замка хода: два хода одной роли
 * в одном чате одновременно идти не могут.
 */
const openTraces = new Map<string, TurnTrace>();

function traceKey(chatId: string, roleId: string): string {
  return `${chatId}\u0000${roleId}`;
}

/** Положить трейс хода в реестр (зовётся из начала хода). */
export function registerTurnTrace(chatId: string, roleId: string, trace: TurnTrace): void {
  openTraces.set(traceKey(chatId, roleId), trace);
}

/** Снять трейс с реестра (зовётся из finally хода). */
export function unregisterTurnTrace(chatId: string, roleId: string): void {
  openTraces.delete(traceKey(chatId, roleId));
}

/** Трейс текущего хода этой роли в этом чате, если он открыт. */
export function traceOfChatTurn(chatId: string | null | undefined, roleId: string | null | undefined): TurnTrace | null {
  if (!chatId || !roleId) return null;
  return openTraces.get(traceKey(chatId, roleId)) ?? null;
}
