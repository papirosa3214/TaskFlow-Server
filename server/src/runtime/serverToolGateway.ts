// Единый серверный шлюз для Помощника: модель не изучает каталог операций и
// MCP-сервисов, а формулирует потребность. Сервер сам находит разрешённую
// операцию или внешнюю команду, проверяет аргументы и выполняет вызов. Если
// не хватает аргументов или совпадение неоднозначно — возвращает только одну
// точную схему/несколько кандидатов, а не весь каталог.

import { Type } from "typebox";
import { Check, Errors } from "typebox/value";
import { dropNullArguments } from "./refusalAutofix.js";
import type { Tool } from "./universalTaskflow.js";

export const SERVER_GATEWAY_TOOL_NAME = "taskflow_do";

export type GatewayExternalInput = {
  id: string;
  request?: string;
  service?: string;
  tool_name?: string;
  arguments?: Record<string, unknown>;
  signal?: AbortSignal;
};

export type ExternalToolGateway = {
  services: { id: string; purpose: string }[];
  resolve: (input: GatewayExternalInput) => Promise<any | undefined>;
};

const STOP_WORDS = new Set([
  "что", "как", "это", "мне", "нам", "его", "она", "они", "для", "или", "при",
  "уже", "нужно", "надо", "пожалуйста", "можешь", "сделай", "помоги", "есть",
  "нет", "все", "там", "тут", "еще", "ещё", "про", "над", "под", "без", "через",
  "после", "перед", "также", "можно", "нужен", "нужна", "нужны", "по", "на", "в",
  "во", "с", "со", "к", "ко", "от", "до", "из", "за", "и", "а", "но", "не", "да", "ли",
  "the", "and", "for", "with", "from", "that", "this", "into", "please",
]);

const MIN_CONFIDENT_SCORE = 5;
const MIN_CONFIDENT_GAP = 2;

/** Ошибка команды о нехватке или невалидности аргументов → needs_arguments.
 *  Узко: голые «требуется»/«required»/«must be» встречаются и в runtime-
 *  ошибках, и тогда повтор схемы зацикливает модель на тех же аргументах. */
export function isMissingArgumentError(message: string, fieldNames: readonly string[] = []): boolean {
  if (/Укажи(?:те)?(?![а-яё])|требу(?:ется|ются)\s+(?:аргумент|параметр|поле|указать|передать|задать)|(?:аргумент|параметр|поле)\w*\s+обязательн|обязательн\w*\s+(?:аргумент|параметр|поле)|must\s+be\s+(?:provided|specified|supplied)|required\s+(?:argument|parameter|field)|missing\s+(?:required\s+)?(?:argument|parameter|field)|INVALID_ARGUMENTS/i.test(message)) return true;
  // Голые «не указан»/«is required» без имени поля схемы бывают и у конфига
  // провайдера («apiKey is required»), и тогда схема зацикливает модель.
  if (!/(?:is|are)\s+required|не указан[аоы]?/i.test(message)) return false;
  const lowered = message.toLowerCase();
  return fieldNames.some((name) => name && lowered.includes(name.toLowerCase()));
}

function words(text: string): string[] {
  return [...new Set(text
    .toLowerCase()
    .split(/[^a-zа-яё0-9_]+/i)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w)))];
}

/** Упоминание внешнего хоста — консервативно: слово целиком или со обычным
 *  падежным окончанием («маке», «хостом»). «Макет» и «хостинг» хост не
 *  открывают; «ноутбук»/«компьютер» — не синонимы, умышленно не включены. */
const HOST_MENTION_RE =
  /(?<![a-zа-яё0-9_])(?:mac(?:os|book)?|host(?:s|ed)?|windows|виндовс(?:а|у|е)?|винда(?:у|е|ой)?|мак(?:бук(?:а|у|ом|е)?|а|у|ом|е|и)?|хост(?:а|у|ом|е|ы|ов|ам|ах)?|удал[её]нн(?:ая|ый|ое|ого|ому|ом|а|у|о|ые|ых|ым))(?![a-zа-яё0-9_])/iu;

export function hostMentioned(text: string): boolean {
  return HOST_MENTION_RE.test(text);
}

const LIST_CAPABILITY_WORDS = new Set([
  "что", "какие", "какой", "какая", "ты", "тебя", "у", "умеешь", "можешь",
  "и", "или", "доступно", "доступны", "доступен", "доступна", "доступные",
  "доступный", "доступных", "есть", "имеющиеся",
  "имеются", "все", "всё", "всех", "список", "перечисли", "перечислить",
  "покажи", "показать", "выведи", "инструменты", "инструмент", "инструментов",
  "операции", "операция", "операций", "команды", "команда", "команд",
  "сервисы", "сервис", "сервисов", "интеграции", "интеграция", "интеграций",
  "возможности", "возможностей", "функции", "функция", "делать", "сделать",
]);

/** Запрос целиком о возможностях шлюза: все слова — про список/доступность,
 *  объекта действия («мои задачи», «список файлов») в нём нет. */
function isCapabilityListRequest(request: string): boolean {
  const raw = request.toLowerCase().split(/[^a-zа-яё0-9_]+/iu).filter(Boolean);
  if (!raw.length || !raw.every((word) => LIST_CAPABILITY_WORDS.has(word))) return false;
  return /(?:умеешь|можешь|доступн|инструмент|операци|команд|сервис|интеграци|возможност|список|перечисли)/u.test(request.toLowerCase());
}

function stem(word: string): string {
  if (word.length < 5) return word;
  let value = word;
  for (let i = 0; i < 2; i++) {
    const next = value.replace(
      /(иями|ями|ами|ого|ому|ему|ыми|ими|ировать|овать|евать|ать|ить|еть|ия|ию|ии|ей|ой|ом|ем|ах|ях|ов|ев|ую|юю|ый|ий|ая|ое|ые|ся|сь|ы|и|а|я|у|ю|е|о|ь)$/u,
      "",
    );
    if (next.length < 3) break;
    value = next;
  }
  return value;
}

function commonPrefix(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i++;
  return i;
}

const SYNONYM_PAIRS: [string, string[]][] = [
  ["перезапуск", ["restart", "run"]], ["перезапустить", ["restart", "run"]], ["перезапусти", ["restart", "run"]],
  ["запуск", ["start", "run"]], ["запустить", ["start", "run"]], ["запусти", ["start", "run"]],
  ["остановить", ["stop"]], ["останови", ["stop"]], ["остановка", ["stop"]],
  ["собрать", ["build"]], ["собери", ["build"]], ["сборка", ["build"]],
  ["проверить", ["check", "health"]], ["проверь", ["check", "health"]], ["проверка", ["check"]],
  ["показать", ["show", "list", "get"]], ["покажи", ["show", "list", "get"]], ["список", ["list"]],
  ["получить", ["get", "list"]], ["открыть", ["open"]], ["закрыть", ["close"]],
  ["создать", ["create", "add"]], ["создай", ["create", "add"]], ["добавить", ["add", "create"]],
  ["задача", ["task"]], ["задачи", ["task", "tasks"]], ["задачу", ["task"]], ["карточка", ["task", "card"]],
  ["проект", ["project"]], ["проекта", ["project"]], ["проекты", ["project"]],
  ["сервер", ["server", "service"]], ["сервера", ["server", "service"]], ["сервис", ["service", "server"]],
  ["логи", ["log", "logs"]], ["лог", ["log", "logs"]], ["файл", ["file"]], ["файлы", ["file", "files"]],
  ["чат", ["chat"]], ["чаты", ["chat", "chats"]], ["сообщение", ["message"]], ["сообщения", ["message", "messages"]],
  ["почта", ["mail"]], ["письмо", ["mail"]], ["письма", ["mail"]], ["память", ["memory"]], ["запомнить", ["remember"]],
  ["напоминание", ["reminder"]], ["напомнить", ["reminder", "notify"]], ["календарь", ["calendar"]],
  ["роль", ["role"]], ["роли", ["role"]], ["слот", ["slot"]], ["слота", ["slot"]], ["план", ["plan"]],
  ["навык", ["skill"]], ["навыки", ["skill", "skills"]], ["правило", ["rule"]], ["правила", ["rule", "rules"]],
  ["документ", ["doc"]], ["документы", ["doc", "docs"]], ["артефакт", ["artifact"]],
  ["найти", ["find", "search"]], ["найди", ["find", "search"]], ["поиск", ["search", "find"]], ["искать", ["search", "find"]],
  ["состояние", ["status"]], ["статус", ["status"]], ["результат", ["result"]], ["доступ", ["access"]],
  ["владелец", ["owner"]], ["шаг", ["step", "subtask"]], ["шаги", ["step", "subtask"]],
  ["тест", ["test"]], ["тесты", ["test", "tests"]], ["здоровье", ["health"]], ["диагностика", ["diagnose", "diagnostics"]],
  ["удалить", ["delete", "remove"]], ["удали", ["delete", "remove"]],
];
const SYNONYMS = new Map<string, string[]>();
for (const [word, aliases] of SYNONYM_PAIRS) {
  for (const key of [word, stem(word)]) {
    const previous = SYNONYMS.get(key) ?? [];
    SYNONYMS.set(key, [...new Set([...previous, ...aliases])]);
  }
}
function expandTokens(tokens: string[]): string[] {
  const out = new Set<string>();
  for (const token of tokens) {
    out.add(token);
    // Стем отдельным токеном не добавляем: иначе одно слово запроса
    // считается несколько раз (исходное + стем + синонимы) и завышает
    // оценку. Стем нужен только для поиска синонимов и внутри tokenMatches.
    const normalized = stem(token);
    for (const alias of SYNONYMS.get(token) ?? SYNONYMS.get(normalized) ?? []) out.add(alias);
  }
  return [...out];
}

/** «не забудь»/«не забывай» — вежливая просьба сделать, а не отрицание. */
const NEGATION_EXCEPTIONS = new Set(["забудь", "забудьте", "забывай", "забывайте"]);

/** Токены с учётом отрицания: «не перезапусти, а покажи логи» не должно
 *  оценивать перезапуск. Слова после «не»/«без» внутри клаузы (до запятой
 *  или «а»/«но») вычитаются из расширенного положительного набора. */
function scoringTokens(text: string): string[] {
  const clauses = text.toLowerCase().split(/[,.;:!?]+|\s+(?:а|но)\s+/u);
  const positive: string[] = [];
  const negative: string[] = [];
  for (const clause of clauses) {
    const raw = clause.split(/[^a-zа-яё0-9_]+/iu).filter(Boolean);
    // Пару «не забудь» выбрасываем целиком: она просит действие, а не отменяет его.
    const kept: string[] = [];
    for (let index = 0; index < raw.length; index += 1) {
      const word = raw[index];
      if ((word === "не" || word === "без") && NEGATION_EXCEPTIONS.has(raw[index + 1] ?? "")) {
        index += 1;
        continue;
      }
      kept.push(word);
    }
    const negIndex = kept.findIndex((word) => word === "не" || word === "без");
    if (negIndex >= 0) {
      positive.push(...kept.slice(0, negIndex));
      negative.push(...kept.slice(negIndex + 1));
    } else {
      positive.push(...kept);
    }
  }
  const posWords = words(positive.join(" "));
  const negWords = words(negative.join(" "));
  const negExpanded = new Set(expandTokens(negWords));
  return expandTokens(posWords).filter((token) => !negExpanded.has(token) || posWords.includes(token));
}

function tokenMatches(token: string, candidate: string): boolean {
  if (token === candidate) return true;
  if (token.length >= 4 && candidate.length >= 4) {
    if (candidate.includes(token) || token.includes(candidate)) return true;
    if (commonPrefix(token, candidate) >= 4) return true;
    const ts = stem(token);
    const cs = stem(candidate);
    if (ts.length >= 4 && cs.length >= 4 && (ts === cs || commonPrefix(ts, cs) >= 4)) return true;
  }
  return false;
}

function scoreText(text: string, tokens: string[]): number {
  const lowered = text.toLowerCase();
  const textWords = words(lowered);
  let total = 0;
  for (const token of tokens) {
    if (lowered.includes(token)) total += 1;
    else if (textWords.some((word) => tokenMatches(token, word))) total += 1;
  }
  return total;
}

function scoreTool(tool: Tool, tokens: string[]): number {
  if (!tokens.length) return 0;
  const name = tool.name.toLowerCase();
  const simple = name.replace(/^taskflow_/, "");
  const parts = name.split(/[_\s-]+/);
  const description = String(tool.description ?? "").slice(0, 400);
  const descriptionWords = words(description);
  let total = 0;
  for (const token of tokens) {
    if (name === token) total += 12;
    else if (simple === token) total += 10;
    else if (parts.some((part) => part === token || tokenMatches(token, part))) total += 5;
    else if (name.includes(token)) total += 4;
    if (description.toLowerCase().includes(token)) total += 2;
    else if (descriptionWords.some((word) => tokenMatches(token, word))) total += 1;
  }
  return total;
}

function fieldsOf(schema: any): string {
  const props = schema?.properties ?? {};
  const required = new Set<string>(Array.isArray(schema?.required) ? schema.required : []);
  const names = Object.keys(props);
  return names.length ? names.map((name) => (required.has(name) ? name : `${name}?`)).join(", ") : "без полей";
}

function brief(value: unknown, limit = 320): string {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function issuesOf(schema: any, args: unknown): string[] {
  try {
    return [...Errors(schema, args)].slice(0, 4).map((issue: any) =>
      `${issue.instancePath || issue.path || "/"}: ${issue.message}`,
    );
  } catch {
    return ["аргументы не соответствуют схеме"];
  }
}

function result(data: unknown, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    ...(details ? { details } : {}),
  };
}

function schemaCard(target: { kind: "internal" | "mcp"; name: string; description: string; parameters: any; service?: string }) {
  return {
    kind: target.kind,
    tool_name: target.name,
    ...(target.service ? { service: target.service } : {}),
    description: brief(target.description),
    fields: fieldsOf(target.parameters),
    parameters: target.parameters,
  };
}

function schemaResponse(input: {
  status: "needs_arguments";
  target: { kind: "internal" | "mcp"; name: string; description: string; parameters: any; service?: string };
  error?: string;
  issues?: string[];
  note?: string;
  hint?: string;
}) {
  const nested = Boolean(input.target.parameters?.properties && Object.prototype.hasOwnProperty.call(input.target.parameters.properties, "arguments"));
  const hint = input.hint ?? "Повтори taskflow_do с теми же request/service/tool_name и аргументами в arguments по этой схеме.";
  return result({
    ok: false,
    status: input.status,
    ...(input.error ? { error: input.error } : {}),
    ...(input.issues?.length ? { issues: input.issues } : {}),
    ...(input.note ? { external_error: input.note } : {}),
    resolved: schemaCard(input.target),
    hint: `${hint}${nested ? ' У этой команды аргументы вкладываются в {"arguments": { ...поля команды }}.' : ""}`,
  }, { gateway: { status: input.status, tool: input.target.name, ...(input.target.service ? { service: input.target.service } : {}), ...(input.note ? { external_error: input.note } : {}) } });
}

function ambiguousResponse(choices: { kind: "internal" | "mcp" | "service"; name: string; tool_name?: string; description: string; fields: string; service?: string }[], note?: string) {
  return result({
    ok: false,
    status: "ambiguous",
    choices: choices.map((choice) => ({
      kind: choice.kind,
      ...(choice.tool_name ? { tool_name: choice.tool_name } : choice.kind !== "service" && choice.name ? { tool_name: choice.name } : {}),
      ...(choice.service ? { service: choice.service } : {}),
      description: brief(choice.description, 220),
      fields: choice.fields,
    })),
    ...(note ? { external_error: note } : {}),
    hint: "Уточни request или передай tool_name (и service) выбранного варианта, затем снова вызови taskflow_do.",
  }, { gateway: { status: "ambiguous", choices: choices.map((c) => c.name), ...(note ? { external_error: note } : {}) } });
}

function notFoundResponse(input: { request?: string; tool_name?: string; service?: string; services?: { id: string; purpose: string }[]; note?: string }) {
  return result({
    ok: false,
    status: "not_found",
    error: input.tool_name
      ? `Не нашёл команду «${input.tool_name}»${input.service ? ` в интеграции «${input.service}»` : ""}.`
      : "Не нашёл подходящую операцию или интеграцию по запросу.",
    ...(input.services?.length ? { services: input.services } : {}),
    ...(input.note ? { external_error: input.note } : {}),
    hint: "Сформулируй request конкретнее, укажи tool_name из списка (taskflow_do {\"list\":true} вернёт доступные имена) или service для внешней интеграции.",
  }, { gateway: { status: "not_found", ...(input.note ? { external_error: input.note } : {}) } });
}

function needsRequestResponse(error: string) {
  return result({
    ok: false,
    status: "needs_request",
    error,
    hint: "Например: {\"request\":\"перезапусти сервер taskflow-server\",\"arguments\":{...}} или {\"list\":true} для списка доступных команд.",
  }, { gateway: { status: "needs_request" } });
}

/** Извлекает текст из результата инструмента (для проверки ошибок). */
function resultText(value: any): string {
  return (Array.isArray(value?.content) ? value.content : [])
    .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
    .join("\n");
}

/** Внешний шлюз отвечает details.gateway.status; разбор JSON-текста — только запасной путь. */
function isNotFoundResult(value: any): boolean {
  const status = value?.details?.gateway?.status;
  if (typeof status === "string") return status === "not_found";
  try {
    return (JSON.parse(resultText(value)) as any)?.status === "not_found";
  } catch {
    return false;
  }
}

function wrapNestedArguments(schema: any, rawArgs: Record<string, unknown>): Record<string, unknown> | undefined {
  const props = schema?.properties;
  if (!props || !Object.prototype.hasOwnProperty.call(props, "arguments")) return undefined;
  if (Object.prototype.hasOwnProperty.call(rawArgs, "arguments")) {
    // Аргументы уже вложены, но рядом лежат плоские поля команды: докладываем
    // их внутрь только если итог целиком проходит схему, иначе — как есть.
    const nested = rawArgs.arguments;
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) return undefined;
    const inner: Record<string, unknown> = { ...(nested as Record<string, unknown>) };
    const top: Record<string, unknown> = {};
    let moved = false;
    for (const [key, value] of Object.entries(rawArgs)) {
      if (key === "arguments") continue;
      if (Object.prototype.hasOwnProperty.call(props, key)) top[key] = value;
      else { inner[key] = value; moved = true; }
    }
    if (!moved) return undefined;
    const merged = { ...top, arguments: inner };
    return Check(schema, merged) ? merged : undefined;
  }
  const whole = { arguments: rawArgs };
  if (Check(schema, whole)) return whole;
  const top: Record<string, unknown> = {};
  const inner: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (Object.prototype.hasOwnProperty.call(props, key)) top[key] = value;
    else inner[key] = value;
  }
  if (!Object.keys(inner).length) return undefined;
  const split = { ...top, arguments: inner };
  return Check(schema, split) ? split : undefined;
}

export function createServerToolGateway(options: {
  targets: Tool[];
  named?: Tool[];
  direct?: Tool[];
  authorize: (name: string) => boolean;
  external?: ExternalToolGateway;
  excluded?: ReadonlySet<string>;
  rankingFilter?: (tool: Tool, request: string, tokens: string[]) => boolean;
  /** Источник инструмента для карточек схем: MCP-адаптеры, а не внутренние операции. */
  kindOf?: (name: string) => "internal" | "mcp";
}): Tool {
  const kindOf = options.kindOf ?? (() => "internal" as const);
  const excluded = new Set<string>([
    SERVER_GATEWAY_TOOL_NAME,
    "taskflow_tools",
    "taskflow_batch",
    "taskflow_integrations",
    "taskflow_integration_call",
    ...(options.excluded ?? []),
  ]);
  const targets = options.targets.filter((tool) => !excluded.has(tool.name) && options.authorize(tool.name));
  const directTools = (options.direct ?? []).filter((tool) => !excluded.has(tool.name) && options.authorize(tool.name));
  const byName = new Map<string, Tool>();
  for (const tool of [...targets, ...directTools, ...(options.named ?? [])]) {
    if (excluded.has(tool.name) || !options.authorize(tool.name)) continue;
    if (!byName.has(tool.name)) byName.set(tool.name, tool);
  }
  const directNames = new Set(directTools.map((tool) => tool.name));
  const external = options.external;
  const externalServiceByLower = new Map((external?.services ?? []).map((service) => [service.id.toLowerCase(), service.id]));
  const canonicalService = (name: string): string | undefined => externalServiceByLower.get(name.toLowerCase());
  const allowedNamed = (options.named ?? []).filter((tool) => !excluded.has(tool.name) && options.authorize(tool.name));
  const byLowerName = new Map<string, Tool>();
  for (const tool of [...targets, ...directTools, ...allowedNamed]) {
    const key = tool.name.toLowerCase();
    if (!byLowerName.has(key)) byLowerName.set(key, tool);
  }

  function availableResponse() {
    const direct = [...directNames].sort().join(", ");
    const tools = [...byName.keys()]
      .filter((name) => !directNames.has(name))
      .sort()
      .join(", ");
    const services = (external?.services ?? []).map((service) => `${service.id}: ${service.purpose}`).join("; ");
    return result({
      ok: true,
      available: {
        direct,
        tools,
        ...(services ? { services } : {}),
      },
      hint: "Вызывай taskflow_do с request словами или tool_name из списка; аргументы передавай в arguments по схеме, которая придёт в needs_arguments. Для внешних команд укажи service или tool_name.",
    }, { gateway: { status: "list" } });
  }

  function nearResponse(askedName: string, note?: string) {
    const tokens = scoringTokens(askedName);
    const pool: Tool[] = [];
    const seen = new Set<string>();
    for (const candidate of [...targets, ...directTools, ...allowedNamed]) {
      if (!seen.has(candidate.name)) {
        seen.add(candidate.name);
        pool.push(candidate);
      }
    }
    const near = pool
      .filter((candidate) => !options.rankingFilter || options.rankingFilter(candidate, askedName, tokens))
      .map((candidate) => ({ tool: candidate, score: scoreTool(candidate, tokens) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, 3);
    // Один близкий кандидат с явным отрывом — сразу его схема, а не ambiguous.
    if (near.length && near[0].score >= MIN_CONFIDENT_SCORE &&
      (near.length === 1 || near[0].score - near[1].score >= MIN_CONFIDENT_GAP)) {
      const candidate = near[0].tool;
      return schemaResponse({
        status: "needs_arguments",
        target: { kind: kindOf(candidate.name), name: candidate.name, description: candidate.description, parameters: candidate.parameters },
        error: `Команды «${askedName}» нет; ближайшая по имени — «${candidate.name}».`,
        hint: `Повтори taskflow_do с tool_name «${candidate.name}» и аргументами в arguments по этой схеме.`,
        note,
      });
    }
    if (near.length) {
      return ambiguousResponse(near.map(({ tool: candidate }) => ({
        kind: kindOf(candidate.name),
        name: candidate.name,
        description: candidate.description,
        fields: fieldsOf(candidate.parameters),
      })), note);
    }
    return notFoundResponse({ tool_name: askedName, services: external?.services, note });
  }

  async function resolveExternal(input: {
    id: string;
    request?: string;
    service?: string;
    tool_name?: string;
    arguments?: Record<string, unknown>;
    signal?: AbortSignal;
  }) {
    if (!external) return undefined;
    try {
      return await external.resolve(input);
    } catch (error) {
      // Ошибка самого MCP-вызова (таймаут, отказ, сетевая) должна дойти до
      // модели как ошибка инструмента, а не маскироваться под «не нашёл».
      throw error;
    }
  }

  /** Запасной (неявный) внешний вызов: ошибка не убивает подбор, а уходит
   *  заметкой в итоговый ответ, чтобы внутренний путь продолжил работу. */
  async function tryExternal(input: Parameters<typeof resolveExternal>[0]) {
    try {
      return { value: await resolveExternal(input), error: undefined as string | undefined };
    } catch (error) {
      return { value: undefined, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function executeTarget(input: {
    id: string;
    request: string;
    service?: string;
    tool_name: string;
    arguments?: Record<string, unknown>;
    signal?: AbortSignal;
    onUpdate?: any;
  }, tool: Tool) {
    const argsProvided = input.arguments !== undefined;
    const rawArgs = input.arguments;
    if (argsProvided && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
      return schemaResponse({
        status: "needs_arguments",
        target: { kind: kindOf(tool.name), name: tool.name, description: tool.description, parameters: tool.parameters },
        error: "arguments должны быть объектом с полями команды.",
      });
    }
    // Поля с null/undefined обёртка операций отбрасывает сама; здесь делаем
    // то же до Check, иначе шлюз отклоняет то, что операция приняла бы.
    let preparedArgs = argsProvided && rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? dropNullArguments(rawArgs as Record<string, unknown>).args
      : rawArgs;
    if (argsProvided && preparedArgs && typeof preparedArgs === "object" && !Array.isArray(preparedArgs) && !Check(tool.parameters, preparedArgs)) {
      const wrapped = wrapNestedArguments(tool.parameters, preparedArgs as Record<string, unknown>);
      if (wrapped) preparedArgs = wrapped;
    }
    if (argsProvided && !Check(tool.parameters, preparedArgs)) {
      return schemaResponse({
        status: "needs_arguments",
        target: { kind: kindOf(tool.name), name: tool.name, description: tool.description, parameters: tool.parameters },
        error: "Аргументы не соответствуют схеме.",
        issues: issuesOf(tool.parameters, preparedArgs),
      });
    }
    if (!argsProvided && !Check(tool.parameters, {})) {
      return schemaResponse({
        status: "needs_arguments",
        target: { kind: kindOf(tool.name), name: tool.name, description: tool.description, parameters: tool.parameters },
        error: "Не хватает аргументов.",
      });
    }
    const callArgs = argsProvided ? preparedArgs : {};
    let output: any;
    try {
      output = await tool.execute(input.id, callArgs, input.signal, input.onUpdate);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const missingArgument = isMissingArgumentError(message, Object.keys(tool.parameters?.properties ?? {}));
      if (missingArgument) {
        return schemaResponse({
          status: "needs_arguments",
          target: { kind: kindOf(tool.name), name: tool.name, description: tool.description, parameters: tool.parameters },
          error: message,
        });
      }
      throw error;
    }
    if (output && typeof output === "object") {
      output.details = { ...(output.details ?? {}), gateway: { kind: kindOf(tool.name), tool: tool.name } };
    }
    return output;
  }

  const tool: Tool = {
    name: SERVER_GATEWAY_TOOL_NAME,
    description:
      "Единый серверный вызов: опиши request словами, что нужно сделать (например «перезапусти сервер», «найди в Gortex ...», «покажи мои задачи»), и при необходимости передай аргументы в arguments (плоские поля рядом с request тоже соберутся в arguments). " +
      "Если не знаешь доступные имена — вызови taskflow_do один раз с {\"list\":true} (или без аргументов): вернётся компактный список прямых инструментов, операций и интеграций. " +
      "Сервер сам подберёт разрешённую внутреннюю операцию или MCP-команду (service можно указать явно), проверит аргументы и выполнит её. " +
      "В tool_name можно передать и прямой инструмент (например taskflow_script, read, grep). " +
      "Если аргументов не хватает или вариант неоднозначен — вернёт только точную схему одной команды либо пару кандидатов, без всего каталога. " +
      "Не перебирай имена наугад и не вызывай taskflow_tools/taskflow_integrations ради списка: сначала taskflow_do {\"list\":true}.",
    parameters: Type.Object({
      list: Type.Optional(Type.Union([Type.Boolean(), Type.String(), Type.Array(Type.String())], { description: "true — вернуть компактный список доступных прямых инструментов, операций и интеграций; не-boolean значение передаётся команде как её аргумент list" })),
      request: Type.Optional(Type.String({ description: "что нужно сделать словами или имя нужной команды" })),
      tool_name: Type.Optional(Type.String({ description: "необязательно: точное имя команды, например taskflow_project_run или taskflow_script" })),
      service: Type.Optional(Type.String({ description: "необязательно: id внешней интеграции, например gortex" })),
      arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "аргументы команды; если полей не знаешь — не передавай" })),
    }, { additionalProperties: true }),
    execute: async (id: string, raw: any, signal?: AbortSignal, onUpdate?: any) => {
      const request = typeof raw?.request === "string" ? raw.request.trim() : "";
      const askedName = typeof raw?.tool_name === "string" ? raw.tool_name.trim() : "";
      const askedService = typeof raw?.service === "string" ? raw.service.trim() : "";
      // Плоские поля рядом с request/tool_name — те же аргументы команды:
      // раньше схема шлюза их молча отбрасывала. Резервные ключи не трогаем,
      // кроме «list»: управляющий флаг он только при list:true, а иначе это
      // может быть реальное поле команды (например list:"Семья").
      const RESERVED = new Set(["list", "request", "tool_name", "service", "arguments"]);
      const flatArgs: Record<string, unknown> = {};
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw)) {
          if (RESERVED.has(key) && !(key === "list" && typeof value !== "boolean")) continue;
          flatArgs[key] = value;
        }
      }
      const nestedArgs = raw?.arguments;
      const nestedIsObject = nestedArgs && typeof nestedArgs === "object" && !Array.isArray(nestedArgs);
      const hasArgs = Object.keys(flatArgs).length > 0 ||
        (nestedArgs !== undefined && !(nestedIsObject && Object.keys(nestedArgs).length === 0));
      const args: unknown = raw?.arguments === undefined && !Object.keys(flatArgs).length
        ? undefined
        : nestedIsObject
          ? { ...dropNullArguments(flatArgs).args, ...(nestedArgs as Record<string, unknown>) }
          : nestedArgs !== undefined
            ? nestedArgs
            : dropNullArguments(flatArgs).args;
      // Вопрос о возможностях не отменяется плоским list ("all" и т.п.), но
      // явный arguments означает вызов: «список инструментов» с аргументами
      // не должен молча превращаться в справку.
      const hasExplicitArguments = nestedArgs !== undefined && !(nestedIsObject && Object.keys(nestedArgs).length === 0);
      const listIntent = !askedName && !askedService && !hasExplicitArguments && isCapabilityListRequest(request);
      // Явный list:true со смысловой нагрузкой (request/tool_name/service/
      // аргументы) — это вызов, а не запрос списка; аргументы не игнорируем.
      const listRequested = raw?.list === true && !request && !askedName && !askedService && !hasArgs;
      if (listRequested || listIntent) {
        return availableResponse();
      }
      if (!request && !askedName && !askedService) {
        if (hasArgs) {
          return needsRequestResponse("Аргументы без request/tool_name не выполнены: укажи, что нужно сделать, или точное имя команды.");
        }
        return availableResponse();
      }
      if (!request && !askedName && askedService) {
        if (hasArgs) {
          return needsRequestResponse("Для вызова из интеграции укажи request или tool_name; один лишь service с аргументами ничего не выполняет.");
        }
        const canonical = canonicalService(askedService);
        if (!external || !canonical) {
          return notFoundResponse({ service: askedService, services: external?.services });
        }
        const externalResult = await resolveExternal({ id, service: canonical, signal });
        if (externalResult !== undefined) return externalResult;
        return notFoundResponse({ service: askedService, services: external?.services });
      }
      const tokens = scoringTokens(`${request} ${askedName}`);
      const askedIsTaskflow = askedName.toLowerCase().startsWith("taskflow_");

      // Точное имя внутренней/прямой операции — самый надёжный путь, даже если
      // модель ошибочно продублировала service: иначе валидный внутренний
      // инструмент ушёл бы во внешнюю интеграцию и не нашёлся там по имени.
      // Имя сравниваем без учёта регистра, выполняем каноническое.
      const exactTool = askedName ? byLowerName.get(askedName.toLowerCase()) : undefined;
      if (exactTool) {
        return executeTarget({ id, request, service: undefined, tool_name: exactTool.name, arguments: args as any, signal, onUpdate }, exactTool);
      }

      // Явно выбранная интеграция идёт во внешний шлюз.
      if (askedService) {
        const canonical = canonicalService(askedService);
        if (!external || !canonical) {
          return notFoundResponse({ request, tool_name: askedName || undefined, service: askedService, services: external?.services });
        }
        const externalResult = await resolveExternal({
          id, request, service: canonical, tool_name: askedName || undefined, arguments: args as any, signal,
        });
        if (externalResult !== undefined) return externalResult;
        return notFoundResponse({ request, tool_name: askedName || undefined, service: askedService, services: external?.services });
      }

      if (askedName) {
        const serviceByPrefix = external?.services.find((service) => askedName.toLowerCase().startsWith(`${service.id.toLowerCase()}_`));
        if (serviceByPrefix) {
          const externalResult = await resolveExternal({
            id, request, service: serviceByPrefix.id, tool_name: askedName, arguments: args as any, signal,
          });
          if (externalResult !== undefined) return externalResult;
          return notFoundResponse({ request, tool_name: askedName, service: serviceByPrefix.id, services: external?.services });
        }
        if (askedIsTaskflow) return nearResponse(askedName);
        // Неизвестное имя без префикса taskflow может быть внешней командой;
        // ошибка внешнего пути не отменяет близкие внутренние имена.
        if (external) {
          const attempt = await tryExternal({
            id, request, tool_name: askedName, arguments: args as any, signal,
          });
          if (attempt.value !== undefined) return attempt.value;
          return nearResponse(askedName, attempt.error);
        }
        return nearResponse(askedName);
      }

      // В запросе названы сразу две интеграции — сервисный ambiguous сразу,
      // без звонков наружу. Одна названная — сначала внешний шлюз, но его
      // результат запоминаем: повторно за ход не резолвим.
      const namedServices = [...new Set(tokens.map((token) => canonicalService(token)).filter((id): id is string => Boolean(id)))];
      if (namedServices.length > 1) {
        return ambiguousResponse(namedServices.map((serviceId) => ({
          kind: "service" as const,
          name: serviceId,
          tool_name: "",
          service: serviceId,
          description: external?.services.find((service) => service.id === serviceId)?.purpose ?? "",
          fields: "без полей",
        })));
      }
      let externalTried = false;
      let externalStored: any;
      let externalNote: string | undefined;
      const namedExternal = namedServices[0];
      if (namedExternal) {
        externalTried = true;
        const attempt = await tryExternal({
          id, request, service: namedExternal, arguments: args as any, signal,
        });
        externalStored = attempt.value;
        externalNote = attempt.error;
        if (externalStored !== undefined && !isNotFoundResult(externalStored)) return externalStored;
      }

      const candidates: Tool[] = [];
      const seen = new Set<string>();
      for (const candidate of [...targets, ...directTools]) {
        if (!seen.has(candidate.name)) {
          seen.add(candidate.name);
          candidates.push(candidate);
        }
      }
      const ranked = candidates
        .filter((candidate) => !options.rankingFilter || options.rankingFilter(candidate, request, tokens))
        .map((candidate) => ({ tool: candidate, score: scoreTool(candidate, tokens) }))
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
      const confidentInternal = ranked.length > 0 && ranked[0].score >= MIN_CONFIDENT_SCORE &&
        (ranked.length === 1 || ranked[0].score - ranked[1].score >= MIN_CONFIDENT_GAP);

      if (confidentInternal) {
        const chosen = ranked[0].tool;
        return executeTarget({ id, request, service: undefined, tool_name: chosen.name, arguments: args as any, signal, onUpdate }, chosen);
      }

      // Внешний MCP-шлюз сам решает, подходит ли запрос какой-то интеграции.
      // Но его not_found не должен перекрывать внутренние кандидаты: если
      // внешний сервис ничего не нашёл, а внутри есть совпадения, модель
      // должна увидеть ambiguous/вызов внутреннего, а не тупик. Названный
      // выше сервис повторно не спрашиваем — берём сохранённый результат.
      if (external && !externalTried) {
        externalTried = true;
        const attempt = await tryExternal({
          id, request, tool_name: undefined, arguments: args as any, signal,
        });
        externalStored = attempt.value;
        externalNote = attempt.error;
      }
      if (externalStored !== undefined && !(ranked.length > 0 && isNotFoundResult(externalStored))) return externalStored;

      // Слабый единственный кандидат не выполняем: показываем его схему
      // через ambiguous, чтобы модель подтвердила выбор.
      if (ranked.length > 0) {
        return ambiguousResponse(ranked.slice(0, 3).map(({ tool: candidate }) => ({
          kind: kindOf(candidate.name),
          name: candidate.name,
          description: candidate.description,
          fields: fieldsOf(candidate.parameters),
        })), externalNote);
      }
      return notFoundResponse({
        request,
        tool_name: askedName || undefined,
        service: askedService || undefined,
        services: external?.services,
        note: externalNote,
      });
    },
  };
  return tool;
}

/** Приблизительный подбор MCP-команды по тексту запроса (используется шлюзом
 *  интеграций и тестами). Возвращает упорядоченные кандидаты с оценкой. */
export function rankGatewayTools(tools: Tool[], request: string): { tool: Tool; score: number }[] {
  const tokens = scoringTokens(request);
  return tools
    .map((tool) => ({ tool, score: scoreTool(tool, tokens) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
}

export function gatewayTokens(text: string): string[] {
  return words(text);
}

export function gatewayExpandedTokens(text: string): string[] {
  return scoringTokens(text);
}

export function gatewayTextScore(text: string, tokens: string[]): number {
  return scoreText(text, tokens);
}

export function gatewayResultText(value: any): string {
  return resultText(value);
}

export function gatewaySchemaFields(schema: any): string {
  return fieldsOf(schema);
}

export function gatewayBrief(text: unknown): string {
  return brief(text);
}

export function gatewayIssues(schema: any, args: unknown): string[] {
  return issuesOf(schema, args);
}
