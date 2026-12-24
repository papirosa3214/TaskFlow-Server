// Подсказки к отказам инструментов в чате Помощника (секретаря).
//
// Правило владельца 09.12.2026: «отказ без подсказки — потерянный ход». Роль
// видит текст отказа и должна сразу понять, что сделать иначе, а не повторять
// тот же вызов. Здесь собраны подсказки для самых частых отказов живого чата
// (срез role_tool_audit за 7 дней): сдача пункта плана, навыки, офлайн-машина,
// пути, режим чтения. Только чат Помощника: карточки и задачи не затрагиваются.
//
// Подсказка добавляется в конец текста отказа, если её там ещё нет. Если отказ
// уже говорит, что делать («вызови…», «передай…», «укажи…»), лишний текст не
// дописываем — только для незнакомых отказов даём общий совет.

/** Это чат Помощника (не карточка/задача): роль secretary и нет taskId. */
export function isAssistantChat(scope: {
  role?: string | null;
  chatId?: string | null;
  taskId?: string | null;
}): boolean {
  return scope.role === "secretary" && Boolean(scope.chatId) && !scope.taskId;
}

const CHAT_ERROR_HINTS: Array<{ re: RegExp; hint: string }> = [
  // Сдача пункта плана (taskflow_work_item_submit): понятные шаги вместо
  // повторной сдачи того же самого (53+7+5 отказов за неделю).
  {
    re: /Нужна отдельная успешная проверка: прочитай итог после последнего действия/,
    hint:
      "после последнего изменения вызови читающий инструмент (read, grep или taskflow_chat_read) и повтори taskflow_work_item_submit с verification: что именно проверил и какой результат. Без нового чтения та же сдача снова получит отказ.",
  },
  {
    re: /Нужна отдельная успешная проверка: выполни новое действие по пункту после замечания/,
    hint:
      "после замечания по пункту сделай новое действие или перепроверку, прочитай результат и повтори сдачу с verification.",
  },
  {
    re: /Нужна фактическая проверка: выполни операции по пункту/,
    hint:
      "выполни по пункту реальное действие инструментом (не словами), прочитай результат и повтори сдачу с verification.",
  },
  {
    re: /Передай результат проверки в verification/,
    hint: "добавь в вызов verification: что проверил и что подтвердилось (1–2 предложения).",
  },
  {
    re: /Для проверки прочитай результаты/,
    hint: "прочитай перечисленные результаты штатным инструментом (чат — taskflow_chat_read с chat_id), затем повтори сдачу.",
  },
  {
    re: /Оцени независимые части плана: передай delegate_items/,
    hint:
      "в taskflow_work_plan передай delegate_items — id пунктов, которые делает другая роль, или [] если все пункты твои.",
  },
  // Навыки.
  {
    re: /Навык не установлен у этой роли/,
    hint:
      "Используй taskflow_skill с action=list. Если навыка нет в списке, не повторяй вызов.",
  },
  {
    re: /уже применён в этом ходу с теми же аргументами/,
    hint: "сценарий навыка уже получен в этом ходу — используй его из предыдущего ответа, повторный вызов не нужен.",
  },
  // Машины и пути.
  {
    re: /машина «[^»]+» сейчас офлайн/,
    hint:
      ".110 (server-110) — твоя собственная виртуальная машина, где ты уже работаешь: не подключайся к ней через taskflow_host_* и не передавай server-110 как machine, локальные команды и файлы на .110 выполняй обычными инструментами (bash, read, edit, write, grep, find, ls). taskflow_hosts и taskflow_host_* нужны только для удалённого Mac: проверь доступные удалённые машины через taskflow_hosts, дождись её выхода на связь или скажи владельцу, что машина офлайн. Сразу тот же вызов не повторяй.",
  },
  {
    re: /Путь выходит за разрешённую папку проекта/,
    hint: "передай путь внутри разрешённой папки проекта; список машин и корней — taskflow_hosts.",
  },
  {
    re: /Файл вне доступной рабочей папки/,
    hint:
      "Ищи в выбранной рабочей папке. Если файл за её пределами, попроси владельца выбрать нужную папку.",
  },
  {
    re: /команда не входит в список чтения|не в белом списке/,
    hint:
      "taskflow_inspect выполняет только безопасные команды чтения без перенаправлений и склеек. Для запуска или изменения используй taskflow_script или taskflow_host_bash.",
  },
  // Связь и роли.
  {
    re: /Укажи адресата \(to\) или сообщение, на которое отвечаешь \(reply_to\)/,
    hint: "передай to (кому адресовано) или reply_to (id сообщения-адресата); одно из двух обязательно.",
  },
  {
    re: /Интеграция недоступна для этой роли/,
    hint: "не повторяй вызов: интеграция не выдана этой роли. Скажи владельцу, какая интеграция нужна.",
  },
  {
    re: /Эта команда не найдена или недоступна/,
    hint: "проверь точное имя команды в описании taskflow_integration_call; выдумывать имя нельзя.",
  },
  // Память (страховка, если отказ пришёл от API мимо проверки инструмента).
  {
    re: /scope:\s*team\s*\|\s*role\s*\|\s*project/,
    hint:
      'поле scope должно быть одним из: role, team, project. Пример: {"text": "…", "kind": "lesson", "scope": "team"}.',
  },
];

/** Уже есть подсказка или пример — второй раз не дописываем. */
const HAS_HINT = /(?:Что делать|Подсказка|Исправь|Пример)\s*[:—-]/i;
/** Отказ уже говорит, что сделать (инструкция инструмента или сервера). */
const HAS_NEXT_STEP =
  /(?:вызови|используй|передай|укажи|прочитай|дождись|сделай|открой|выполни|повтори|скажи|сообщи|сдай|заполни|выбери|не повторяй|остановись|проверь|закрой|вернись)/i;

const GENERIC_HINT =
  "не повторяй тот же вызов без изменений: исправь аргументы по тексту отказа или скажи владельцу, чего не хватает.";

/** Подсказка «что делать» к тексту отказа; null — специфичной нет. */
export function chatToolErrorHint(toolName: string, message: string): string | null {
  if (!message) return null;
  if ((toolName === "taskflow_memory" || toolName === "taskflow_recall")
      && /Tool\s+["']?taskflow_(?:memory|recall)["']?\s+not\s+found/i.test(message))
    return 'Используй taskflow_recall с тем же query. Менять поисковую фразу не нужно.';
  if (toolName === "taskflow_secret_status" && /secret_request_id\s*[:/]/i.test(message))
    return 'Уже создал запрос секрета — передай его secret_request_id. Если запроса ещё нет, используй taskflow_secret_request. Значение секрета не проси в чате.';

  for (const { re, hint } of CHAT_ERROR_HINTS) {
    if (re.test(message)) return hint;
  }
  void toolName;
  return null;
}

/**
 * Текст отказа с подсказкой. Уже объяснённый отказ возвращается как есть;
 * к незнакомому без инструкции дописывается общий совет.
 */
export function withChatToolErrorHint(toolName: string, message: string): string {
  const text = typeof message === "string" ? message : "";
  if (!text.trim()) return text;
  if (HAS_HINT.test(text)) return text;
  const specific = chatToolErrorHint(toolName, text);
  if (specific) return `${text}\nЧто делать: ${specific}`;
  if (HAS_NEXT_STEP.test(text)) return text;
  return `${text}\nЧто делать: ${GENERIC_HINT}`;
}

/** Результат инструмента (content:[{type:"text",text}]) — дописать подсказку на месте. */
export function appendChatErrorHintToResult(result: any, toolName: string): boolean {
  const parts = Array.isArray(result?.content) ? result.content : [];
  let changed = false;
  for (const part of parts) {
    if (typeof part?.text !== "string") continue;
    const next = withChatToolErrorHint(toolName, part.text);
    if (next !== part.text) {
      part.text = next;
      changed = true;
    }
  }
  return changed;
}
