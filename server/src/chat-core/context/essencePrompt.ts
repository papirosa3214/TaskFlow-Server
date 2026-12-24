/**
 * Промпт и разбор ответа для журнала смысла (владелец 02.12.2026).
 *
 * Владелец: «тезисы не по каждому ходу, а ходов 3-5, вызов модели… и нормально
 * промпты задать». Здесь только текст задания и разбор ответа — без сети и БД,
 * чтобы формат можно было проверить тестом и менять, не трогая транспорт.
 */
export interface TranscriptTurn {
  /** `owner` — владелец, `role` — роль. */
  author: "owner" | "role";
  text: string;
}

/** Ярлыки, которые журнал принимает. Всё остальное моделью — мусор. */
export const ESSENCE_LABELS = ["ТЕЗИС", "РЕШЕНИЕ", "ОТКРЫТО", "ДЕЙСТВИЕ"] as const;

export const ESSENCE_SYSTEM_PROMPT = `Ты — архивариус рабочего чата. Твоя работа: сохранить СМЫСЛ переписки так, чтобы через месяц по твоим записям можно было восстановить, что решили и ПОЧЕМУ.

Не пересказывай диалог. Не хвали. Не задавай вопросов. Не пиши вступлений и выводов.

Верни от 3 до 8 строк. Каждая строка начинается с одного ярлыка:
ТЕЗИС: <что установлено или выяснено — факт, который остаётся верным>
РЕШЕНИЕ: <что решили> — ПРИЧИНА: <почему именно так и что отвергли>
ОТКРЫТО: <что не сделано и от чего это зависит>
ДЕЙСТВИЕ: <что конкретно сделано: файл, коммит, команда, замер>

Правила:
- только то, что есть в переписке; ничего не додумывай;
- имена файлов, коммитов, команд и чисел сохраняй дословно;
- если решений не было — верни только ТЕЗИС и ДЕЙСТВИЕ;
- каждая строка — до 220 символов: сокращай формулировку, а не смысл;
- пиши по-русски, коротко, без «в данной переписке».`;

/** Потолок одной строки журнала: длинные простыни в промпт не влезают. */
export const ESSENCE_LINE_CHARS = 320;

/** Сколько символов одного сообщения берём для смысловой выжимки. */
export const TRANSCRIPT_MESSAGE_CHARS = 700;
/** Потолок всего транскрипта: локальная модель не должна захлебнуться. */
export const TRANSCRIPT_MAX_CHARS = 8_000;

/** Непрерывный префикс новых сообщений: следующий проход начнётся сразу за ним. */
export function buildEssenceUserPrompt(
  turns: TranscriptTurn[],
  options: { maxChars?: number; messageChars?: number } = {},
): { prompt: string; coveredMessages: number } {
  const maxChars = options.maxChars ?? TRANSCRIPT_MAX_CHARS;
  const messageChars = options.messageChars ?? TRANSCRIPT_MESSAGE_CHARS;
  const heading = "Переписка (сверху вниз, по времени):\n\n";
  const lines: string[] = [];
  let length = heading.length;
  for (const turn of turns) {
    const text = turn.text.replace(/\s+/g, " ").trim();
    const clipped = text.length > messageChars ? `${text.slice(0, messageChars)}…` : text;
    const line = `${turn.author === "owner" ? "Владелец" : "Роль"}: ${clipped}`;
    const cost = line.length + Number(lines.length > 0);
    if (length + cost > maxChars) break;
    lines.push(line);
    length += cost;
  }
  return { prompt: lines.length ? heading + lines.join("\n") : "", coveredMessages: lines.length };
}

/**
 * Разбор ответа локальной модели. Оставляем только строки с ярлыками —
 * болтовню, markdown и «Конечно, вот журнал:» модель всё равно добавляет.
 */
export function parseEssenceAnswer(answer: string): string | null {
  // Модель любит markdown: `- **ТЕЗИС**: …` — звёздочки вокруг ярлыка снимаем,
  // иначе строка-решение теряется и в журнал уходит половина смысла.
  const label = new RegExp(
    `^(?:[-*•]\\s*)?(?:\\*{1,2})?(${ESSENCE_LABELS.join("|")})(?:\\*{1,2})?\\s*[:：]\\s*(.+)$`,
    "i",
  );
  const kept: string[] = [];
  for (const raw of String(answer ?? "").split("\n")) {
    const line = raw.replace(/^\s*[-*•]\s*/, "").trim();
    const match = line.match(label);
    if (!match) continue;
    const name = match[1].toUpperCase();
    const body = match[2].trim().replace(/\s+/g, " ");
    if (!body) continue;
    kept.push(`${name}: ${body.length > ESSENCE_LINE_CHARS ? `${body.slice(0, ESSENCE_LINE_CHARS)}…` : body}`);
  }
  return kept.length ? kept.join("\n") : null;
}

/**
 * Пора ли собирать журнал. `true` — накопилось достаточно нового и прошло
 * достаточно времени. Правило чистое: часы и счётчики приходят снаружи.
 */
export function essenceBatchDue(input: {
  newMessages: number;
  lastRunAt: number | null;
  now: number;
  minMessages?: number;
  cooldownMs?: number;
}): boolean {
  const minMessages = input.minMessages ?? 6;
  const cooldownMs = input.cooldownMs ?? 10 * 60_000;
  if (input.newMessages < minMessages) return false;
  if (input.lastRunAt === null) return true;
  return input.now - input.lastRunAt >= cooldownMs;
}
