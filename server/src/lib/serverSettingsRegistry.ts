// Реестр серверных параметров (MAK-95). Контракт зафиксирован в
// docs/2026-10-08-server-settings-registry.md: один источник правды
// по умолчанию для всего, что раньше жило в `process.env.X` россыпью.
//
// Правила:
//  — ключ пишется в `server_settings` только когда владелец меняет
//    значение; если ключа в БД нет — читается `DEFAULTS[key]`. Seed
//    значений при старте не выполняется (миграция 119 — пустая таблица).
//  — здесь нет обращений к БД и нет `process.env` (кроме DEV-override
//    ниже); модуль чистый и подключается в любом контексте.
//  — метаданные используются UI и валидацией PUT; при добавлении
//    параметра добавляйте запись сюда, а не константу в модуль-потребитель.
//
// DEV-override: при старте через `tsx watch` и в тестах удобно переопределить
// дефолт значением из окружения без записи в БД. Если переменная
// окружения `TASKFLOW_SETTING_<key>` задана — она выигрывает над хардкодом.
// Это совместимо с прежней семантикой «env правИт стартовое значение»
// (контракт, раздел «Чего не делаем»).
import os from "node:os";

/** Node-окружение для будущих os-aware настроек (например,
 *  дефолтного пути `~/.local/state` на разных платформах). Сейчас
 *  не используется, но импорт оставлен ради явной зависимости. */
void os;

export type SettingGroup =
  | "тишина"
  | "перезапуски"
  | "расписания"
  | "снимки"
  | "автоимпорт"
  | "linear"
  | "таймауты"
  | "лимиты"
  | "режим_приёма"
  | "интеграция"
  | "память"
  | "чаты"
  | "цикл_ролей"
  | "подсказки"
  | "ограничения";

export type SettingKind =
  | "duration_min"
  | "duration_sec"
  | "duration_ms"
  | "interval_ms"
  | "int"
  | "bool"
  | "enum"
  | "string";

export type ServerSetting = {
  key: string;
  label: string;
  group: SettingGroup;
  kind: SettingKind;
  default: number | boolean | string;
  min?: number;
  max?: number;
  options?: readonly string[];
  applies_to: string[];
  description?: string;
};

/** Группы параметров — порядок рендера в UI. */
export const SETTING_GROUP_ORDER: readonly SettingGroup[] = [
  "тишина",
  "перезапуски",
  "расписания",
  "снимки",
  "автоимпорт",
  "linear",
  "таймауты",
  "лимиты",
  "цикл_ролей",
  "подсказки",
  "ограничения",
  "режим_приёма",
  "интеграция",
  "чаты",
] as const;

/**
 * Источник правды по умолчанию. Каждый ключ соответствует строке в
 * `SERVER_SETTINGS` ниже — тип проверяется через `SettingOf<K>`.
 */
export const DEFAULTS = {
  snapshot_keep: 20,
  chat_model_requests_per_turn: 0,
  chat_goal_max_turns: 10,
  chat_work_reviewer_model: "",
  chat_plan_hint_current_pct: 80,
  chat_plan_hint_next_pct: 82,
  chat_item_max_actions: 100,
  chat_work_max_tool_calls: 20,
  pi_retry_enabled: true,
  pi_retry_max_retries: 1,
  pi_retry_base_delay_ms: 1000,
  pi_retry_max_delay_ms: 5000,
  // Контекст и компакция (30.11.2026): новые поведения выключены, пока не включены
  // осознанно. Выключенный флаг = прежнее поведение, слово в слово.
  web_search_brave_answers: false,
  tool_result_cap_enabled: false,
  tool_result_max_chars: 16_000,
  compaction_token_threshold_enabled: false,
  // Владелец 08.12.2026: выжимку делает явно названная модель, а не та, что
  // случайно стоит у роли. Пусто — модель роли (прежнее поведение).
  compaction_model: "",
  context_high_pct: 60,
  context_low_pct: 35,
  // Журнал смыслов чата (владелец 02.12.2026): сборка тезисов локальной моделью
  essence_batch_enabled: true,
  essence_min_messages: 6,
  essence_cooldown_min: 10,
  essence_sync_enabled: true,
  essence_sync_delay_min: 30,
  essence_prompt_entries: 6,
  essence_prompt_max_chars: 2_500,
  // Чаты: тумблеры поведения очередей (владелец 14.11.2026)
  chat_queue_defer_enabled: false,
  chat_delivery_journal_enabled: true,
  delegation_arbiter_enabled: true,
  voice_delegate_only: false,
  role_run_concurrency: 3,
  // Тишина
  stall_after_min: 10,
  provider_probe_interval_ms: 5 * 60_000,

  // Перезапуски
  slot_stop_summary_ms: 30_000,
  slot_stop_summary: true,
  max_restarts_per_window: 2,

  // Расписания
  scheduler_interval_ms: 5 * 60_000,
  retry_delay_min: 5,
  retry_limit: 3,

  // Снимки
  snapshot_interval_min: 5,

  // Автоимпорт Linear
  linear_autoimport_interval_ms: 5 * 60_000,
  linear_autoimport_stale_ms: 30 * 60_000,
  linear_autoimport_enabled: true,

  // Запись в Linear
  linear_sync_enabled: true,
  linear_sync_interval_min: 1,

  // Таймауты
  embedding_timeout_ms: 30_000,
  embedding_model: "bge-m3-embed:latest",
  memory_duplicate_similarity: 92,

  // Лимиты

  // Подсказки и сторожа сервера (переключаются в «Настройки → Подсказки и автозапуски»)
  hint_memory_consultation_enabled: true,
  hint_thrash_guard_enabled: false,
  hint_status_rhythm_enabled: false,
  hint_secretary_self_check_enabled: true,
  hint_plan_hint_enabled: true,
  hint_thinking_guard_enabled: true,
  hint_thought_review_enabled: true,

  // Наблюдатель за действиями
  activity_observer_enabled: true,

  // Наблюдатель памяти слота (урок в memories)
  memory_observer_enabled: true,
  memory_observer_model: "",
  memory_observer_min_confidence: 60,
  memory_observer_chat_idle_min: 15,

  // Режим приёма
  task_intake_mode: "manual",
  reviewer_first_default: true,

  // Интеграция (LOCK-WORKTREE-MANAGER-20261019)
  auto_merge_mode: "off",
  auto_merge_test_timeout_min: 20,

  // T3 Code: авто-подтверждение запросов разрешения от внешнего агента.
  // off — владельцу задаётся вопрос (прежнее поведение).
  t3_auto_approve: "off" as "off" | "accept",

  // In-process Pi: legacy-шлюз taskflow (operation/arguments) в customTools
  pi_legacy_taskflow_gateway: false,
} as const satisfies Record<string, number | boolean | string>;

export type Defaults = typeof DEFAULTS;
export type DefaultsKey = keyof Defaults;
export type SettingOf<K extends DefaultsKey> = Defaults[K];

/** Метаданные для UI и валидации. Сборка проверяет соответствие
 *  `key`/`kind`/`default` — TS выдаст ошибку при добавлении ключа в
 *  `DEFAULTS` без строки здесь. */
export const SERVER_SETTINGS: readonly ServerSetting[] = [
  { key: "snapshot_keep", label: "Хранить снимков на шаг", group: "снимки", kind: "int", default: DEFAULTS.snapshot_keep, min: 1, max: 200, applies_to: ["runtime/slotWorkSnapshot.ts"],
    description: "Сколько последних снимков рабочего шага хранить. Старые снимки удаляются по мере накопления. Это не резервные копии базы данных и не история чата." },
  { key: "chat_work_max_tool_calls", label: "Вызовов инструментов за ход в режиме «Работа»", group: "ограничения", kind: "int", default: DEFAULTS.chat_work_max_tool_calls, min: 1, max: 1000, applies_to: ["runtime/turnBudget.ts"],
    description: "Сколько раз роль может вызвать инструменты за один ход в режиме «Работа» (по умолчанию 20). На 50%, 80% и 95% лимита роль получает предупреждение в результате инструмента, после исчерпания следующий вызов отклоняется. У других режимов свои пределы." },
  { key: "pi_retry_enabled", label: "Повторять запрос к модели при сбое", group: "ограничения", kind: "bool", default: DEFAULTS.pi_retry_enabled,
    applies_to: ["runtime/PiRuntimeAdapter.ts"],
    description: "Автоматически повторять запрос к провайдеру при таймауте, перегрузке или сетевом сбое. Выключено — ошибка сразу." },
  { key: "pi_retry_max_retries", label: "Повторов запроса к модели", group: "ограничения", kind: "int", default: DEFAULTS.pi_retry_max_retries, min: 0, max: 5, applies_to: ["runtime/PiRuntimeAdapter.ts"],
    description: "Сколько раз автоматически повторить один запрос к модели после сбоя. 0 — не повторять, 1 — один повтор, максимум 5." },
  { key: "pi_retry_base_delay_ms", label: "Пауза перед повтором, мс", group: "ограничения", kind: "int", default: DEFAULTS.pi_retry_base_delay_ms, min: 100, max: 30000, applies_to: ["runtime/PiRuntimeAdapter.ts"],
    description: "Начальная пауза перед автоматическим повтором запроса к модели, миллисекунды. Дальше пауза растёт, но не выше максимальной." },
  { key: "pi_retry_max_delay_ms", label: "Максимальная пауза повтора, мс", group: "ограничения", kind: "int", default: DEFAULTS.pi_retry_max_delay_ms, min: 1000, max: 60000, applies_to: ["runtime/PiRuntimeAdapter.ts"],
    description: "Верхний предел паузы перед повтором запроса к модели, миллисекунды." },
  { key: "chat_item_max_actions", label: "Действий на пункт чек-листа", group: "ограничения", kind: "int", default: DEFAULTS.chat_item_max_actions, min: 1, max: 100,
    description: "Бюджет действий на один пункт чек-листа. После него сервер даёт ещё до 50 действий и сохраняет материалы разбора; затем останавливает пункт. Сдача пункта и управление планом не расходуют бюджет. Перезапуск не обнуляет расход.",
    applies_to: ["runtime/chatActionBudget.ts"] },
  { key: "chat_plan_hint_current_pct", label: "Подсказка «сдай пункт»: порог для текущего пункта, % косинуса", group: "ограничения", kind: "int", default: DEFAULTS.chat_plan_hint_current_pct, min: 50, max: 100, applies_to: ["runtime/chatPlanHints.ts"],
    description: "Насколько действия должны совпасть по смыслу с текущим пунктом, чтобы сервер напомнил сдать его. Ниже порог — подсказки чаще. Сам пункт не закрывается; без доступных эмбеддингов подсказки не будет." },
  { key: "chat_plan_hint_next_pct", label: "Подсказка «сдай пункт»: порог для следующего пункта, % косинуса", group: "ограничения", kind: "int", default: DEFAULTS.chat_plan_hint_next_pct, min: 50, max: 100, applies_to: ["runtime/chatPlanHints.ts"],
    description: "Насколько действия должны совпасть по смыслу со следующим пунктом, чтобы сервер напомнил сдать текущий. Ниже порог — подсказки чаще. Порядок пунктов не меняется." },
  { key: "chat_work_reviewer_model", label: "Модель независимой проверки", group: "ограничения", kind: "string", default: DEFAULTS.chat_work_reviewer_model,
    applies_to: ["runtime/PiRuntimeAdapter.ts"],
    description: "Модель для независимой проверки пункта в рабочем чате. Формат: провайдер/модель. Для локальной Qwen укажи ollama/qwen3.5:9b; для облачной, например, opencode-go/deepseek-v4.1-flash. Пустое значение использует текущую модель исполнителя в отдельном запросе. Если выбранная модель недоступна, проверка остановится: подмена модели не выполняется." },
  { key: "chat_model_requests_per_turn", label: "Запросов к моделям за ход Pi", group: "ограничения", kind: "int", default: DEFAULTS.chat_model_requests_per_turn, min: 0, max: 1000, applies_to: ["routes/chats.ts", "runtime/providerDiagnostics.ts", "lib/jev.ts"],
    description: "0 — только учёт. Положительное число ограничивает новые запросы рабочего чата Pi на поддерживаемом HTTP-транспорте и в JEV. Операции внутри инструментов не расходуют этот лимит. В рабочем чате Pi транспорт, на котором лимит нельзя гарантировать, не запускается при положительном значении. Если обязательная проверка не вмещается, работа остаётся незавершённой." },
  { key: "chat_goal_max_turns", label: "Потолок ходов в режиме «Цель»", group: "ограничения", kind: "int", default: DEFAULTS.chat_goal_max_turns, min: 1, max: 500, applies_to: ["runtime/PiRuntimeAdapter.ts"],
    description: "Сколько ходов может сделать роль, пока выполняет одну цель. По достижении предела цель ставится на паузу, а не помечается выполненной." },
  { key: "tool_result_cap_enabled", label: "Предел одного вывода инструмента", group: "ограничения", kind: "bool", default: DEFAULTS.tool_result_cap_enabled,
    applies_to: ["runtime/toolIntent.ts", "runtime/toolResultArtifact.ts"],
    description: "Ограничивает объём отдельных результатов инструментов, которые попадают в контекст модели. Не применяется к результатам, которые должны вернуться целиком, и к чтению сохранённого вывода по частям." },
  { key: "tool_result_max_chars", label: "Предел текстовой части вывода, символов", group: "ограничения", kind: "int", default: DEFAULTS.tool_result_max_chars, min: 4_000, max: 100_000,
    description: "Размер текста одного результата до сокращения. Если вывод длиннее и ограничение включено, модель получает начало и конец вместо полного текста. Это порог срабатывания, а не точная длина сокращённой версии.",
    applies_to: ["runtime/toolResultArtifact.ts"] },
  { key: "compaction_token_threshold_enabled", label: "Сжатие по токенам, а не по числу сообщений", group: "ограничения", kind: "bool", default: DEFAULTS.compaction_token_threshold_enabled,
    description: "Включено: история сжимается по заполнению окна модели, и TaskFlow управляет этим вместо Pi. Выключено: действует прежнее правило по числу сообщений.",
    applies_to: ["runtime/tokenCompaction.ts", "runtime/PiRuntimeAdapter.ts"] },
  { key: "compaction_model", label: "Модель выжимки контекста", group: "ограничения", kind: "string", default: DEFAULTS.compaction_model,
    description: "Модель, которая пишет краткую выжимку истории для продолжения сессии. Пустое значение означает модель роли; если выбранная не справится, сервер попробует модель роли. Это не «Журнал смыслов» и не запись уроков в AgentMemory.",
    applies_to: ["runtime/compactionFallback.ts", "runtime/PiRuntimeAdapter.ts"] },
  { key: "context_high_pct", label: "Порог сжатия, % окна модели", group: "ограничения", kind: "int", default: DEFAULTS.context_high_pct, min: 30, max: 95,
    description: "При каком заполнении окна модели пора сжать историю. Сжатие может начаться раньше, если нужно заранее оставить место для ответа и обязательного контекста.",
    applies_to: ["runtime/contextBudget.ts"] },
  { key: "context_low_pct", label: "Целевой размер после сжатия, % окна", group: "ограничения", kind: "int", default: DEFAULTS.context_low_pct, min: 10, max: 80,
    description: "До какой доли окна стараемся уменьшить историю. Это цель, а не гарантия: обязательные данные могут занимать больше места и не отбрасываются ради числа.",
    applies_to: ["runtime/contextBudget.ts"] },
  { key: "role_run_concurrency", label: "Одновременных запусков из очереди ролей", group: "ограничения", kind: "int", default: DEFAULTS.role_run_concurrency, min: 1, max: 8, applies_to: ["runtime/roleRunWorker.ts"],
    description: "Сколько заданий из серверной очереди запуска ролей могут выполняться одновременно. Остальные ждут. Это не общий предел для всех чатов и внешних агентов." },
  // Тишина
  { key: "stall_after_min", label: "Тишина перед автоперезапуском", group: "ограничения", kind: "duration_min", default: DEFAULTS.stall_after_min, min: 1, max: 120, applies_to: ["runtime/stalledStepWatcher.ts"],
    description: "Сколько минут рабочий шаг может не подавать признаков активности, прежде чем сервер сочтёт его зависшим. Это не максимальная длительность всей задачи." },
  { key: "provider_probe_interval_ms", label: "Интервал пробы провайдеров", group: "тишина", kind: "interval_ms", default: DEFAULTS.provider_probe_interval_ms, min: 30_000, max: 24 * 60 * 60_000, applies_to: ["runtime/providerProbe.ts"],
    description: "Как часто сервер проверяет доступность провайдеров моделей. Меньший интервал быстрее замечает сбой или восстановление, но чаще делает проверки. Это не таймер чата." },

  // Перезапуски
  { key: "slot_stop_summary_ms", label: "Время на итог остановки", group: "ограничения", kind: "duration_ms", default: DEFAULTS.slot_stop_summary_ms, min: 1000, max: 5 * 60_000, applies_to: ["runtime/inProcessRun.ts"],
    description: "Сколько сервер ждёт выжимку от модели при остановке незавершённого шага. Если модель не ответит, сервер сохранит технический снимок. Работает только при включённом «Писать итог остановки»." },
  { key: "slot_stop_summary", label: "Писать итог остановки", group: "ограничения", kind: "bool", default: DEFAULTS.slot_stop_summary, applies_to: ["runtime/inProcessRun.ts"],
    description: "Перед закрытием незавершённого рабочего шага модель коротко пишет, что сделано, что осталось и что мешает. Если выключить, автоматического текстового итога не будет; технические снимки остаются." },
  { key: "max_restarts_per_window", label: "Перезапусков на слот за 2 часа", group: "ограничения", kind: "int", default: DEFAULTS.max_restarts_per_window, min: 0, max: 10, applies_to: ["runtime/stalledStepWatcher.ts"],
    description: "Сколько раз можно автоматически перезапустить один зависший шаг за два часа. Ноль отключает такие перезапуски. При исчерпании лимита шаг блокируется, а не перезапускается бесконечно." },

  // Расписания
  { key: "web_search_brave_answers", label: "Веб-поиск: выжимки Brave Answers", group: "интеграция", kind: "bool", default: DEFAULTS.web_search_brave_answers, applies_to: ["runtime/inProcessRun.ts"],
    description: "Включать при доступе к тарифу Brave Answers. Один обычный запрос за выжимкой и ссылками; при отказе прежний поиск автоматически не запускается." },
  { key: "auto_merge_mode", label: "Автослияние веток в main", group: "интеграция", kind: "enum", default: DEFAULTS.auto_merge_mode, options: ["off", "dry", "on"], applies_to: ["runtime/worktreeMergeQueue.ts"],
    description: "Управляет автоматическим слиянием рабочих веток в main. «Выкл.» не сливает; пробный режим проверяет, не меняя main; «Вкл.» разрешает слияние после проверок." },
  { key: "auto_merge_test_timeout_min", label: "Таймаут тестов при слиянии", group: "интеграция", kind: "duration_min", default: DEFAULTS.auto_merge_test_timeout_min, min: 1, max: 120, applies_to: ["runtime/worktreeMergeQueue.ts"],
    description: "Сколько сервер ждёт тесты при проверке слияния ветки. После превышения времени эта попытка не считается успешной. Обычные проверки кода вне слияния не затрагивает." },
  { key: "t3_auto_approve", label: "Авто-подтверждение запросов T3 Code", group: "интеграция", kind: "enum", default: DEFAULTS.t3_auto_approve, options: ["off", "accept"], applies_to: ["runtime/t3ApprovalQuestions.ts", "integrations/t3/delegation.ts"],
    description: "Как сервер отвечает на запросы разрешения от T3 Code во время делегирования. «Выкл.» — вопрос владельцу. «Разрешать» — сервер сам подтверждает запрос (accept) без вопроса. Только для делегаций, запущенных по поручению владельца." },
  { key: "pi_legacy_taskflow_gateway", label: "Legacy-шлюз taskflow в Pi", group: "интеграция", kind: "bool", default: DEFAULTS.pi_legacy_taskflow_gateway,
    description: "Возвращает в Pi старый единый инструмент TaskFlow для совместимости. Если выключено, Pi использует отдельные инструменты. Голосовой режим подключает старый шлюз отдельно.",
    applies_to: ["runtime/roleToolCatalog.ts"] },
  { key: "scheduler_interval_ms", label: "Интервал планировщика", group: "расписания", kind: "interval_ms", default: DEFAULTS.scheduler_interval_ms, min: 30_000, max: 24 * 60 * 60_000, applies_to: ["runtime/scheduler.ts"],
    description: "Как часто сервер проверяет, подошло ли время очередного запуска по расписанию. Это частота проверки, а не период повтора отдельной рутины." },
  { key: "retry_delay_min", label: "Задержка перед повтором", group: "расписания", kind: "duration_min", default: DEFAULTS.retry_delay_min, min: 0, max: 1440, applies_to: ["runtime/scheduler.ts"],
    description: "Минимальная пауза перед повторной попыткой планировщика после сбоя. Фактический старт зависит от следующей проверки расписания." },
  { key: "retry_limit", label: "Повторов после сбоя", group: "расписания", kind: "int", default: DEFAULTS.retry_limit, min: 0, max: 50, applies_to: ["runtime/scheduler.ts"],
    description: "Сколько повторных попыток позволяет планировщик после сбоя. Ноль отключает повторы, но не отменяет первый запуск по расписанию." },

  // Снимки
  { key: "snapshot_interval_min", label: "Период техснимков", group: "снимки", kind: "duration_min", default: DEFAULTS.snapshot_interval_min, min: 1, max: 24 * 60, applies_to: ["runtime/slotWorkSnapshot.ts"],
    description: "Как часто сохранять технический снимок активного рабочего шага. Снимок помогает восстановить ход работы и не является резервной копией сервера." },

  // Автоимпорт Linear
  { key: "linear_autoimport_interval_ms", label: "Интервал автоимпорта Linear", group: "автоимпорт", kind: "interval_ms", default: DEFAULTS.linear_autoimport_interval_ms, min: 30_000, max: 24 * 60 * 60_000, applies_to: ["lib/linearAutoImport.ts"],
    description: "Как часто TaskFlow заглядывает в подключённые проекты Linear и забирает подходящие задачи. Если автоимпорт выключен, значение не запускает обмен." },
  { key: "linear_autoimport_stale_ms", label: "Когда сообщать о сбое автоимпорта", group: "автоимпорт", kind: "interval_ms", default: DEFAULTS.linear_autoimport_stale_ms, min: 60_000, max: 24 * 60 * 60_000, applies_to: ["lib/linearAutoImport.ts"],
    description: "Через сколько времени без успешного импорта сообщить, что импорт устарел. Это не возраст задачи и не срок её удаления из Linear." },
  { key: "linear_autoimport_enabled", label: "Автоимпорт Linear включён", group: "автоимпорт", kind: "bool", default: DEFAULTS.linear_autoimport_enabled, applies_to: ["lib/linearAutoImport.ts"],
    description: "Разрешает входящий поток из Linear в TaskFlow. Для работы также нужно включить автоимпорт в подключении владельца. Обратная отправка статусов настраивается отдельно." },

  // Запись в Linear
  { key: "linear_sync_enabled", label: "Запись в Linear включена", group: "linear", kind: "bool", default: DEFAULTS.linear_sync_enabled, applies_to: ["lib/linearSync.ts"],
    description: "Разрешает отправлять в Linear статусы и служебные комментарии по уже связанным задачам. Для работы также нужно включить синхронизацию в подключении владельца. Не импортирует задачи." },
  { key: "linear_sync_interval_min", label: "Интервал записи в Linear", group: "linear", kind: "duration_min", default: DEFAULTS.linear_sync_interval_min, min: 1, max: 60 * 24, applies_to: ["lib/linearSync.ts"],
    description: "Как часто сервер проверяет очередь исходящих изменений и отправляет их в Linear. Не задаёт частоту входящего автоимпорта." },

  // Таймауты
  { key: "embedding_timeout_ms", label: "Таймаут эмбеддингов", group: "таймауты", kind: "interval_ms", default: DEFAULTS.embedding_timeout_ms, min: 1000, max: 10 * 60_000, applies_to: ["lib/embeddingClient.ts"],
    description: "Сколько ждать ответ от модели, которая превращает текст в числа для сравнения по смыслу. По истечении времени такой запрос прекращается. Обычные ответы моделей этот параметр не ограничивает." },
  { key: "embedding_model", label: "Модель эмбеддингов", group: "память", kind: "string", default: DEFAULTS.embedding_model, applies_to: ["lib/embeddingClient.ts", "lib/memory.ts"],
    description: "Модель для сравнения текстов по смыслу. Используется, например, для подсказок по пунктам плана. Это не модель, которая пишет ответы или сводки." },
  { key: "memory_duplicate_similarity", label: "Порог дублей памяти (устарел)", group: "память", kind: "int", default: DEFAULTS.memory_duplicate_similarity, min: 80, max: 99, applies_to: ["lib/memory.ts"],
    description: "Старый порог похожести для объединения заметок в локальной памяти. Этот способ сравнения при записи отключён, поэтому значение не влияет на устранение дублей при сохранении в AgentMemory." },

  // Лимиты

  // Чаты
  { key: "chat_queue_defer_enabled", label: "Откладывать сообщение, пока роль отвечает", group: "чаты", kind: "bool", default: DEFAULTS.chat_queue_defer_enabled,
    description: "Когда роль уже отвечает, новое сообщение ждёт завершения её хода. Если выключено, сообщение сразу передаётся серверу без ожидания в этой очереди.",
    applies_to: ["routes/chats.ts"] },
  { key: "chat_delivery_journal_enabled", label: "Журнал доставки ходов чата", group: "чаты", kind: "bool", default: DEFAULTS.chat_delivery_journal_enabled,
    description: "Сохраняет на сервере очередь сообщений ролям. Это помогает восстановить ход после перезапуска и не отправить его дважды. Без журнала ожидающий ответ может потеряться.",
    applies_to: ["routes/chats.ts", "lib/chatMessages.ts"] },

  { key: "delegation_arbiter_enabled", label: "Арбитр подготовки делегирования", group: "чаты", kind: "bool", default: DEFAULTS.delegation_arbiter_enabled,
    description: "Проверяет смысл поручения и согласованность плана перед вызовом роли или ветки. Выключено — отдельная смысловая проверка и требование плана не выполняются. Права инструментов, ограничения вызовов и подтверждения защищённых операций остаются.",
    applies_to: ["runtime/delegationGuard.ts", "runtime/roleCallTool.ts", "runtime/secretaryVoiceBranch.ts"] },
  { key: "voice_delegate_only", label: "Голос: поручения текстовому Помощнику", group: "чаты", kind: "bool", default: DEFAULTS.voice_delegate_only,
    description: "Голосовой собеседник передаёт поручения текстовому Помощнику в отдельную ветку, оставляя только передачу поручения, служебный список и чтение локальной сводки зрения. Исходный текстовый каталог и права не меняются.",
    applies_to: ["lib/secretaryVoiceTools.ts"] },

  // Подсказки и сторожа (экран «Подсказки и автозапуски»)
  { key: "hint_memory_consultation_enabled", label: "Подсказка «обратись к памяти»", group: "подсказки", kind: "bool", default: DEFAULTS.hint_memory_consultation_enabled, applies_to: ["runtime/PiRuntimeAdapter.ts", "runtime/inProcessRun.ts"],
    description: "Напоминает роли в чате и задаче поискать похожий случай в памяти или базе знаний, если первые 10 инструментов прошли без такого обращения. Выключено — напоминание не создаётся." },
  { key: "hint_thrash_guard_enabled", label: "Сторож топтания (повторы и чтения)", group: "подсказки", kind: "bool", default: DEFAULTS.hint_thrash_guard_enabled, applies_to: ["runtime/PiRuntimeAdapter.ts", "runtime/inProcessRun.ts"],
    description: "Замечает повтор одинакового вызова и длинные серии чтений, просит сменить действие. По умолчанию выключен (решение владельца 03.12.2026); включён — снова шлёт подсказки." },
  { key: "hint_status_rhythm_enabled", label: "Подсказка «промежуточный статус»", group: "подсказки", kind: "bool", default: DEFAULTS.hint_status_rhythm_enabled, applies_to: ["runtime/PiRuntimeAdapter.ts", "runtime/inProcessRun.ts"],
    description: "Просит роль коротко написать в чат, где она, после длинной серии шагов без сообщения. По умолчанию выключена (решение владельца 03.12.2026)." },
  { key: "hint_secretary_self_check_enabled", label: "Самопроверка Помощника", group: "подсказки", kind: "bool", default: DEFAULTS.hint_secretary_self_check_enabled, applies_to: ["runtime/secretarySelfCheckGuard.ts"],
    description: "Мягкая подсказка Помощнику при повторе вызова, ошибке инструмента или неподтверждённом действии. Работает в чате; это не новое поручение владельца." },
  { key: "hint_plan_hint_enabled", label: "Подсказка «сдай пункт»", group: "подсказки", kind: "bool", default: DEFAULTS.hint_plan_hint_enabled, applies_to: ["runtime/chatPlanHints.ts"],
    description: "Сравнивает промежуточный ответ роли с пунктом чек-листа и напоминает сдать пункт. Пороги меняются в «Параметрах сервера». Выключено — подсказка не создаётся, проверка пункта работает как обычно." },
  { key: "hint_thinking_guard_enabled", label: "Сторож повторяющихся рассуждений", group: "подсказки", kind: "bool", default: DEFAULTS.hint_thinking_guard_enabled, applies_to: ["runtime/inProcessRun.ts"],
    description: "Просит перейти к проверяемому действию, если роль повторяет одну и ту же мысль. Работает в задачах." },
  { key: "hint_thought_review_enabled", label: "Проверка направления работы (JEV)", group: "подсказки", kind: "bool", default: DEFAULTS.hint_thought_review_enabled, applies_to: ["runtime/inProcessRun.ts", "lib/thoughtReviewJev.ts"],
    description: "Отдаёт мысли роли на разбор оценщику и добавляет замечание при отклонении. Дополнительно управляется сценарием thought_review в настройках JEV." },

  // Наблюдатель
  { key: "activity_observer_enabled", label: "Наблюдатель за действиями включён", group: "подсказки", kind: "bool", default: DEFAULTS.activity_observer_enabled, applies_to: ["routes/activity.ts"],
    description: "Разрешает делать короткие пояснения по недавним действиям агента в открытой рабочей карточке. Не принимает решений за агента, не пишет в AgentMemory и не отключает сами события." },
  { key: "memory_observer_enabled", label: "Наблюдатель памяти включён", group: "память", kind: "bool", default: DEFAULTS.memory_observer_enabled, applies_to: ["runtime/slotMemoryObserver.ts"],
    description: "Автоматически выделяет отдельные факты, уроки и предпочтения из личных чатов и завершённых шагов. Сохраняет их в память роли в AgentMemory. Если выключить, прежние записи останутся." },
  { key: "memory_observer_model", label: "Модель наблюдателя памяти", group: "память", kind: "string", default: DEFAULTS.memory_observer_model, applies_to: ["runtime/slotMemoryObserver.ts"],
    description: "Модель, которая выбирает, что сохранить надолго. Если выбрать облачную модель, ей могут передаваться фрагменты личного чата или итога шага. Пустое значение берёт модель из маршрута «Аналитик», а не гарантирует локальную обработку." },
  { key: "memory_observer_chat_idle_min", label: "Тишина в чате до наблюдателя памяти, мин", group: "память", kind: "int", default: DEFAULTS.memory_observer_chat_idle_min, applies_to: ["runtime/chatMemoryObserver.ts"],
    description: "Сколько минут тишины в личном чате нужно дождаться перед фоновым разбором. При закрытии сессии проверка может начаться отдельно. На сохранение уроков из завершённых шагов пауза не влияет." },
  { key: "memory_observer_min_confidence", label: "Порог уверенности наблюдателя памяти, %", group: "память", kind: "int", default: DEFAULTS.memory_observer_min_confidence, min: 50, max: 95, applies_to: ["runtime/slotMemoryObserver.ts"],
    description: "Ниже этой уверенности наблюдатель не сохраняет предложенный факт или урок. Выше порог — меньше записей, но часть полезных выводов тоже может не пройти." },
  { key: "essence_batch_enabled", label: "Журнал смыслов чата: собирать тезисы", group: "память", kind: "bool", default: DEFAULTS.essence_batch_enabled,
    description: "Журнал смыслов: локальная модель выписывает тезисы, решения и их причины из новых сообщений. Это не выжимка компактора и не отдельные уроки наблюдателя. Если выключить, регламент сжатия истории не меняется.",
    applies_to: ["runtime/essenceBatch.ts"] },
  { key: "essence_min_messages", label: "Журнал смыслов: сообщений до сборки", group: "память", kind: "int", default: DEFAULTS.essence_min_messages, min: 2, max: 50,
    description: "Сколько новых сообщений должно накопиться для сборки тезисов. Шесть сообщений обычно означают примерно три обмена «вы написали — роль ответила».",
    applies_to: ["runtime/essenceBatch.ts"] },
  { key: "essence_cooldown_min", label: "Журнал смыслов: пауза между сборками, мин", group: "память", kind: "duration_min", default: DEFAULTS.essence_cooldown_min, min: 0, max: 1440,
    description: "Минимальная пауза между сборками тезисов в одном чате. Ноль убирает паузу, но не отменяет требование к числу новых сообщений.",
    applies_to: ["runtime/essenceBatch.ts"] },
  { key: "essence_sync_enabled", label: "Журнал смыслов: сам выгружать в память", group: "память", kind: "bool", default: DEFAULTS.essence_sync_enabled,
    description: "Разрешает автоматически переносить уже записанные тезисы в AgentMemory роли при архивации чата и по расписанию. Не отвечает за сбор тезисов.",
    applies_to: ["runtime/essenceMemoryExport.ts"] },
  { key: "essence_sync_delay_min", label: "Журнал смыслов: выдержка перед выгрузкой, мин", group: "память", kind: "duration_min", default: DEFAULTS.essence_sync_delay_min, min: 0, max: 1440,
    description: "Сколько свежие тезисы ждут перед плановой выгрузкой в AgentMemory. Ноль снимает задержку отбора, но сама отправка всё равно зависит от запуска выгрузки.",
    applies_to: ["runtime/essenceMemoryExport.ts"] },
  { key: "essence_prompt_entries", label: "Журнал смыслов: записей в промпт", group: "память", kind: "int", default: DEFAULTS.essence_prompt_entries, min: 1, max: 20,
    description: "Сколько последних записей журнала можно подставить в контекст роли. Не удаляет остальные записи из журнала.",
    applies_to: ["runtime/instructionResources.ts"] },
  { key: "essence_prompt_max_chars", label: "Журнал смыслов: потолок блока в промпте, символов", group: "память", kind: "int", default: DEFAULTS.essence_prompt_max_chars, min: 400, max: 10_000,
    description: "Сколько символов могут занимать подставленные в контекст тезисы. При превышении старые записи не передаются модели, но остаются в журнале.",
    applies_to: ["runtime/instructionResources.ts"] },

  // Режим приёма
  { key: "task_intake_mode", label: "Режим приёма задач", group: "режим_приёма", kind: "enum", default: DEFAULTS.task_intake_mode, options: ["manual", "automatic"], applies_to: ["routes/task-intake.ts"],
    description: "Определяет, будет ли сервер автоматически принимать подходящие поступившие задачи или оставит приём владельцу. Не означает автоматический запуск любого сообщения из чата." },
  { key: "reviewer_first_default", label: "Рецензент первым по умолчанию", group: "режим_приёма", kind: "bool", default: DEFAULTS.reviewer_first_default, applies_to: ["routes/task-intake.ts"],
    description: "Для новых поступлений по умолчанию сначала назначается рецензент, если режим приёма поддерживает такую проверку. Существующие задачи не переписываются." },
];

/** Поиск метаданных по ключу. */
export function getServerSetting(key: string): ServerSetting | undefined {
  return SERVER_SETTINGS.find((s) => s.key === key);
}

/** DEV-override: `TASKFLOW_SETTING_<KEY>` перекрывает DEFAULTS на старте.
 *  Не пишет в БД и не публикует событие — только подменяет то, что
 *  вернёт `getSetting()` до первого `setSetting()` пользователем. */
export function envOverride<K extends DefaultsKey>(
  key: K,
  fallback: Defaults[K],
): Defaults[K] {
  const legacy: Partial<Record<DefaultsKey, string>> = { stall_after_min: "TASKFLOW_STALL_AFTER_MIN", provider_probe_interval_ms: "PROVIDER_PROBE_INTERVAL_MS", embedding_timeout_ms: "EMBEDDING_TIMEOUT_MS", role_run_concurrency: "ROLE_RUN_CONCURRENCY", slot_stop_summary_ms: "TASKFLOW_SLOT_STOP_SUMMARY_MS", slot_stop_summary: "TASKFLOW_SLOT_STOP_SUMMARY" };
  const raw = process.env[`TASKFLOW_SETTING_${key.toUpperCase()}`] ?? (legacy[key] ? process.env[legacy[key]!] : undefined);
  if (raw === undefined) return fallback;
  try {
    if (typeof fallback === "number") {
      const n = Number(raw);
      if (Number.isFinite(n)) return n as Defaults[K];
    } else if (typeof fallback === "boolean") {
      if (raw === "true" || raw === "1") return true as Defaults[K];
      if (raw === "false" || raw === "0") return false as Defaults[K];
    } else {
      return raw as Defaults[K];
    }
  } catch {
    // падаем на fallback
  }
  return fallback;
}

/** Время по умолчанию для DEV-переопределений. Используется только при
 *  первом обращении к реестру; не дёргается на горячем пути. */
export const DEV_OVERRIDES: Defaults = {
  snapshot_keep: envOverride("snapshot_keep", DEFAULTS.snapshot_keep),
  chat_model_requests_per_turn: envOverride("chat_model_requests_per_turn", DEFAULTS.chat_model_requests_per_turn),
  chat_goal_max_turns: envOverride("chat_goal_max_turns", DEFAULTS.chat_goal_max_turns),
  chat_work_reviewer_model: envOverride("chat_work_reviewer_model", DEFAULTS.chat_work_reviewer_model),
  chat_plan_hint_current_pct: envOverride("chat_plan_hint_current_pct", DEFAULTS.chat_plan_hint_current_pct),
  chat_plan_hint_next_pct: envOverride("chat_plan_hint_next_pct", DEFAULTS.chat_plan_hint_next_pct),
  chat_item_max_actions: envOverride("chat_item_max_actions", DEFAULTS.chat_item_max_actions),
  chat_work_max_tool_calls: envOverride("chat_work_max_tool_calls", DEFAULTS.chat_work_max_tool_calls),
  pi_retry_enabled: envOverride("pi_retry_enabled", DEFAULTS.pi_retry_enabled),
  pi_retry_max_retries: envOverride("pi_retry_max_retries", DEFAULTS.pi_retry_max_retries),
  pi_retry_base_delay_ms: envOverride("pi_retry_base_delay_ms", DEFAULTS.pi_retry_base_delay_ms),
  pi_retry_max_delay_ms: envOverride("pi_retry_max_delay_ms", DEFAULTS.pi_retry_max_delay_ms),
  web_search_brave_answers: envOverride("web_search_brave_answers", DEFAULTS.web_search_brave_answers),
  tool_result_cap_enabled: envOverride("tool_result_cap_enabled", DEFAULTS.tool_result_cap_enabled),
  tool_result_max_chars: envOverride("tool_result_max_chars", DEFAULTS.tool_result_max_chars),
  compaction_token_threshold_enabled: envOverride("compaction_token_threshold_enabled", DEFAULTS.compaction_token_threshold_enabled),
  compaction_model: envOverride("compaction_model", DEFAULTS.compaction_model),
  context_high_pct: envOverride("context_high_pct", DEFAULTS.context_high_pct),
  context_low_pct: envOverride("context_low_pct", DEFAULTS.context_low_pct),
  role_run_concurrency: envOverride("role_run_concurrency", DEFAULTS.role_run_concurrency),
  chat_queue_defer_enabled: envOverride("chat_queue_defer_enabled", DEFAULTS.chat_queue_defer_enabled),
  chat_delivery_journal_enabled: envOverride("chat_delivery_journal_enabled", DEFAULTS.chat_delivery_journal_enabled),
  delegation_arbiter_enabled: envOverride("delegation_arbiter_enabled", DEFAULTS.delegation_arbiter_enabled),
  voice_delegate_only: envOverride("voice_delegate_only", DEFAULTS.voice_delegate_only),
  essence_batch_enabled: envOverride("essence_batch_enabled", DEFAULTS.essence_batch_enabled),
  essence_min_messages: envOverride("essence_min_messages", DEFAULTS.essence_min_messages),
  essence_cooldown_min: envOverride("essence_cooldown_min", DEFAULTS.essence_cooldown_min),
  essence_sync_enabled: envOverride("essence_sync_enabled", DEFAULTS.essence_sync_enabled),
  essence_sync_delay_min: envOverride("essence_sync_delay_min", DEFAULTS.essence_sync_delay_min),
  essence_prompt_entries: envOverride("essence_prompt_entries", DEFAULTS.essence_prompt_entries),
  essence_prompt_max_chars: envOverride("essence_prompt_max_chars", DEFAULTS.essence_prompt_max_chars),

  stall_after_min: envOverride("stall_after_min", DEFAULTS.stall_after_min),
  provider_probe_interval_ms: envOverride(
    "provider_probe_interval_ms",
    DEFAULTS.provider_probe_interval_ms,
  ),
  slot_stop_summary_ms: envOverride(
    "slot_stop_summary_ms",
    DEFAULTS.slot_stop_summary_ms,
  ),
  slot_stop_summary: envOverride("slot_stop_summary", DEFAULTS.slot_stop_summary),
  max_restarts_per_window: envOverride(
    "max_restarts_per_window",
    DEFAULTS.max_restarts_per_window,
  ),
  scheduler_interval_ms: envOverride(
    "scheduler_interval_ms",
    DEFAULTS.scheduler_interval_ms,
  ),
  retry_delay_min: envOverride("retry_delay_min", DEFAULTS.retry_delay_min),
  retry_limit: envOverride("retry_limit", DEFAULTS.retry_limit),
  snapshot_interval_min: envOverride(
    "snapshot_interval_min",
    DEFAULTS.snapshot_interval_min,
  ),
  linear_autoimport_interval_ms: envOverride(
    "linear_autoimport_interval_ms",
    DEFAULTS.linear_autoimport_interval_ms,
  ),
  linear_autoimport_stale_ms: envOverride(
    "linear_autoimport_stale_ms",
    DEFAULTS.linear_autoimport_stale_ms,
  ),
  linear_autoimport_enabled: envOverride(
    "linear_autoimport_enabled",
    DEFAULTS.linear_autoimport_enabled,
  ),
  linear_sync_enabled: envOverride("linear_sync_enabled", DEFAULTS.linear_sync_enabled),
  linear_sync_interval_min: envOverride(
    "linear_sync_interval_min",
    DEFAULTS.linear_sync_interval_min,
  ),
  embedding_timeout_ms: envOverride("embedding_timeout_ms", DEFAULTS.embedding_timeout_ms),
  embedding_model: envOverride("embedding_model", DEFAULTS.embedding_model),
  memory_duplicate_similarity: envOverride("memory_duplicate_similarity", DEFAULTS.memory_duplicate_similarity),
  hint_memory_consultation_enabled: envOverride("hint_memory_consultation_enabled", DEFAULTS.hint_memory_consultation_enabled),
  hint_thrash_guard_enabled: envOverride("hint_thrash_guard_enabled", DEFAULTS.hint_thrash_guard_enabled),
  hint_status_rhythm_enabled: envOverride("hint_status_rhythm_enabled", DEFAULTS.hint_status_rhythm_enabled),
  hint_secretary_self_check_enabled: envOverride("hint_secretary_self_check_enabled", DEFAULTS.hint_secretary_self_check_enabled),
  hint_plan_hint_enabled: envOverride("hint_plan_hint_enabled", DEFAULTS.hint_plan_hint_enabled),
  hint_thinking_guard_enabled: envOverride("hint_thinking_guard_enabled", DEFAULTS.hint_thinking_guard_enabled),
  hint_thought_review_enabled: envOverride("hint_thought_review_enabled", DEFAULTS.hint_thought_review_enabled),
  activity_observer_enabled: envOverride("activity_observer_enabled", DEFAULTS.activity_observer_enabled),
  memory_observer_enabled: envOverride("memory_observer_enabled", DEFAULTS.memory_observer_enabled),
  memory_observer_model: envOverride("memory_observer_model", DEFAULTS.memory_observer_model),
  memory_observer_min_confidence: envOverride("memory_observer_min_confidence", DEFAULTS.memory_observer_min_confidence),
  memory_observer_chat_idle_min: envOverride("memory_observer_chat_idle_min", DEFAULTS.memory_observer_chat_idle_min),
  auto_merge_mode: envOverride("auto_merge_mode", DEFAULTS.auto_merge_mode),
  auto_merge_test_timeout_min: envOverride("auto_merge_test_timeout_min", DEFAULTS.auto_merge_test_timeout_min),
  t3_auto_approve: envOverride("t3_auto_approve", DEFAULTS.t3_auto_approve),
  pi_legacy_taskflow_gateway: envOverride("pi_legacy_taskflow_gateway", DEFAULTS.pi_legacy_taskflow_gateway),
  task_intake_mode: envOverride("task_intake_mode", DEFAULTS.task_intake_mode),
  reviewer_first_default: envOverride("reviewer_first_default", DEFAULTS.reviewer_first_default),
} as const;
