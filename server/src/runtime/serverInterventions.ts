import db from "../db.js";
import { getSetting } from "../lib/serverSettings.js";
import { getServerSetting, type DefaultsKey } from "../lib/serverSettingsRegistry.js";
import { SKILL_NAMED_READS_PER_TURN, SKILL_CATALOG_LOOKUPS_PER_TURN } from "./roleSkillsTool.js";

export type InterventionMechanismDef = {
  id: string;
  title: string;
  condition: string;
  scope: string;
  effect: string;
  category: "hint" | "autorun" | "service";
  /** Имена записей в runtime_guard_events (guard или trigger у serverGuidance). */
  journalNames?: string[];
  /** Bool-настройка в реестре сервера: её значение показывает и переключает экран. */
  settingKey?: DefaultsKey;
  /** Постоянное состояние для механизмов без переключателя. */
  enabled?: boolean;
};

/** Единый реестр серверных вмешательств. Добавил механизм сюда (и его
 *  настройку в serverSettingsRegistry) — он сам появится в приложении,
 *  без обновления iOS-клиента. */
export const INTERVENTION_MECHANISMS: readonly InterventionMechanismDef[] = [
  {
    id: "statusRhythm", title: "Промежуточный статус",
    condition: "Серия вызовов инструментов без сообщения роли", scope: "Чаты и задачи",
    effect: "Просит коротко сообщить, где роль находится в работе. Не запускает отдельный ход.",
    category: "hint", journalNames: ["statusRhythm"], settingKey: "hint_status_rhythm_enabled",
  },
  {
    id: "memoryConsultation", title: "Обращение к памяти",
    condition: "Первые 10 инструментов без поиска в памяти или базе знаний", scope: "Чаты и задачи",
    effect: "Один раз за ход напоминает поискать похожий случай. Не требует ещё одного статуса.",
    category: "hint", journalNames: ["memoryConsultation"], settingKey: "hint_memory_consultation_enabled",
  },
  {
    id: "thrash", title: "Повторы и топтание",
    condition: "Повтор одинакового вызова или длинная серия чтений", scope: "Чаты и задачи",
    effect: "Просит использовать полученный результат или сменить действие.",
    category: "hint", journalNames: ["thrash"], settingKey: "hint_thrash_guard_enabled",
  },
  {
    id: "secretarySelfCheck", title: "Самопроверка Помощника",
    condition: "Повтор вызова, ошибка инструмента или неподтверждённое действие", scope: "Чаты",
    effect: "Мягкая подсказка в текущий ход; не является новым поручением владельца.",
    category: "hint", journalNames: ["secretarySelfCheck"], settingKey: "hint_secretary_self_check_enabled",
  },
  {
    id: "thinking_guard", title: "Долгое размышление",
    condition: "Роль повторяет одну и ту же мысль без перехода к действию", scope: "Задачи",
    effect: "Просит перейти к проверяемому действию.",
    category: "hint", journalNames: ["thinking_guard", "thinking"], settingKey: "hint_thinking_guard_enabled",
  },
  {
    id: "thought_review", title: "Проверка направления работы",
    condition: "Проверяющий обнаружил отклонение в ходе задачи", scope: "Задачи",
    effect: "Добавляет замечание в текущую сессию роли.",
    category: "hint", journalNames: ["thought_review"], settingKey: "hint_thought_review_enabled",
  },
  {
    id: "plan_hint", title: "Сдача пункта плана",
    condition: "Ответ похож на завершение текущего пункта или переход к следующему", scope: "Чаты",
    effect: "Просит сдать пункт. Сам не закрывает план; при недоступности проверки пропускается.",
    category: "hint", journalNames: ["plan_hint", "planHint"], settingKey: "hint_plan_hint_enabled",
  },
  {
    id: "subagent", title: "Ответ роли",
    condition: "Специалист закончил работу или вернул ошибку", scope: "Чаты",
    effect: "Система сохраняет результат в исходный чат и ставит продолжение Помощника в очередь, без нового сообщения владельца.",
    category: "autorun", journalNames: ["subagent"], enabled: true,
  },
  {
    id: "background", title: "Завершение фоновой команды",
    condition: "Управляемая фоновая команда закончилась", scope: "Чаты",
    effect: "Результат возвращается в исходную переписку и может автоматически продолжить её.",
    category: "autorun", journalNames: ["background"], enabled: true,
  },
  {
    id: "recovery", title: "Восстановление доставки",
    condition: "Перезапуск сервера, зависшая или неудачная доставка в допустимом окне повтора", scope: "Чаты и задачи",
    effect: "Может возобновить работу через очередь. Это автоматический запуск, а не новое поручение.",
    category: "autorun", journalNames: ["recovery"], enabled: true,
  },
  {
    id: "memoryObserver", title: "Наблюдатель памяти",
    condition: "Длительная тишина или завершение сессии, если наблюдатель включён", scope: "Чаты и задачи",
    effect: "Сохраняет устойчивые выводы в память. Не посылает статус владельцу и сам не продолжает переписку.",
    category: "service", journalNames: ["memoryObserver"], settingKey: "memory_observer_enabled",
  },
  {
    id: "instructions", title: "Инструкции и навыки",
    condition: "Подготовка запуска и явная загрузка навыка", scope: "Чаты и задачи",
    effect: "Общая инструкция, инструкция роли и выбранные навыки влияют на ответы; это не сообщения владельца.",
    category: "service", journalNames: ["instructions"], enabled: true,
  },
  {
    id: "activityObserver", title: "Наблюдатель за действиями",
    condition: "Открытая рабочая карточка и включённый наблюдатель", scope: "Задачи",
    effect: "Разрешает короткие пояснения по недавним действиям агента. Не принимает решений за агента, не пишет в AgentMemory и не отключает сами события.",
    category: "service", journalNames: ["activityObserver"], settingKey: "activity_observer_enabled",
  },
  {
    id: "visor", title: "Визор",
    condition: "Отключён владельцем", scope: "Чаты и задачи",
    effect: "Новые проверки и вопросы не создаются. Ранее открытые вопросы сохраняются отдельно от работы роли.",
    category: "service", journalNames: ["visor"], enabled: false,
  },
];

export type InterventionLimitDef = {
  id: string;
  title: string;
  scope: string;
  settingKeys: DefaultsKey[];
  current: () => string;
  description?: string;
  relatedMechanisms?: string[];
};

function boolLabel(value: unknown): string {
  return value ? "включено" : "выключено";
}

function registryDescription(key: DefaultsKey): string {
  return getServerSetting(key)?.description ?? "";
}

/** Заградительные ограничения — то, на что сервер опирается при подсказках
 *  и остановках. Список живёт здесь; подписи и значения читаются из реестра
 *  настроек, поэтому переключатель в приложении сразу меняет и цифру. */
export const INTERVENTION_LIMITS: readonly InterventionLimitDef[] = [
  {
    id: "turn_budget",
    title: "Бюджет вызовов инструментов за ход",
    scope: "Чаты и задачи",
    settingKeys: ["chat_work_max_tool_calls"],
    description: "Работает в режиме «Работа». На 50%, 80% и 95% лимита роль получает предупреждение в результате инструмента; после потолка следующий вызов отклоняется. Если роль продолжает звать инструменты после отказа, сервер обрывает ход.",
    current: () => `${getSetting("chat_work_max_tool_calls")} вызовов`,
  },
  {
    id: "skills_per_turn",
    title: "Навыков за ход",
    scope: "Чаты и задачи",
    settingKeys: [],
    description: "Сколько именованных навыков и запросов каталога роль может открыть за один ход. Лишние вызовы отклоняются сервером; повтор того же навыка с теми же аргументами тоже отклоняется.",
    current: () => `${SKILL_NAMED_READS_PER_TURN} навыка, ${SKILL_CATALOG_LOOKUPS_PER_TURN} запрос каталога`,
    relatedMechanisms: ["instructions"],
  },
  {
    id: "plan_item_actions",
    title: "Бюджет действий на пункт чек-листа",
    scope: "Чаты",
    settingKeys: ["chat_item_max_actions"],
    description: registryDescription("chat_item_max_actions"),
    current: () => `${getSetting("chat_item_max_actions")} действий (+50 после исчерпания)`,
    relatedMechanisms: ["plan_hint"],
  },
  {
    id: "plan_hint_thresholds",
    title: "Пороги подсказки «сдай пункт»",
    scope: "Чаты",
    settingKeys: ["chat_plan_hint_current_pct", "chat_plan_hint_next_pct"],
    description: "Насколько промежуточный ответ роли должен совпасть по смыслу с текущим и следующим пунктом, чтобы сервер напомнил сдать пункт. Ниже порог — подсказки чаще.",
    current: () => `${getSetting("chat_plan_hint_current_pct")}% / ${getSetting("chat_plan_hint_next_pct")}%`,
    relatedMechanisms: ["plan_hint"],
  },
  {
    id: "reviewer_model",
    title: "Модель независимой проверки",
    scope: "Чаты",
    settingKeys: ["chat_work_reviewer_model"],
    description: registryDescription("chat_work_reviewer_model"),
    current: () => String(getSetting("chat_work_reviewer_model") || "модель роли"),
  },
  {
    id: "model_requests",
    title: "Запросов к моделям за ход Pi",
    scope: "Чаты",
    settingKeys: ["chat_model_requests_per_turn"],
    description: registryDescription("chat_model_requests_per_turn"),
    current: () => {
      const value = Number(getSetting("chat_model_requests_per_turn"));
      return value > 0 ? `${value} запросов` : "0 — только учёт";
    },
  },
  {
    id: "goal_turns",
    title: "Потолок ходов в режиме «Цель»",
    scope: "Чаты",
    settingKeys: ["chat_goal_max_turns"],
    description: registryDescription("chat_goal_max_turns"),
    current: () => `${getSetting("chat_goal_max_turns")} ходов`,
  },
  {
    id: "pi_retry",
    title: "Повтор запроса к модели при сбое",
    scope: "Чаты и задачи",
    settingKeys: ["pi_retry_enabled", "pi_retry_max_retries", "pi_retry_base_delay_ms", "pi_retry_max_delay_ms"],
    description: "Автоматический повтор запроса к провайдеру при таймауте, перегрузке или сетевом сбое. Здесь же число повторов и паузы между ними.",
    current: () => getSetting("pi_retry_enabled")
      ? `${getSetting("pi_retry_max_retries")} повт., пауза ${getSetting("pi_retry_base_delay_ms")}–${getSetting("pi_retry_max_delay_ms")} мс`
      : "выключено",
  },
  {
    id: "tool_result_cap",
    title: "Предел одного вывода инструмента",
    scope: "Чаты и задачи",
    settingKeys: ["tool_result_cap_enabled", "tool_result_max_chars"],
    description: "Ограничивает объём отдельных результатов инструментов, которые попадают в контекст модели. Не применяется к результатам, которые должны вернуться целиком.",
    current: () => getSetting("tool_result_cap_enabled")
      ? `${getSetting("tool_result_max_chars")} символов`
      : "выключено",
  },
  {
    id: "context_compaction",
    title: "Сжатие контекста",
    scope: "Чаты и задачи",
    settingKeys: ["compaction_token_threshold_enabled", "compaction_model", "context_high_pct", "context_low_pct"],
    description: "Когда история сжимается: по заполнению окна модели или по числу сообщений. Порог — при какой доле окна начинать, цель — до какой доли сжимать; модель выжимки можно задать отдельно.",
    current: () => `${boolLabel(getSetting("compaction_token_threshold_enabled"))}: ${getSetting("context_high_pct")}% → ${getSetting("context_low_pct")}%`,
  },
  {
    id: "role_concurrency",
    title: "Одновременных запусков из очереди ролей",
    scope: "Задачи",
    settingKeys: ["role_run_concurrency"],
    description: registryDescription("role_run_concurrency"),
    current: () => `${getSetting("role_run_concurrency")}`,
  },
  {
    id: "stall_timeout",
    title: "Тишина перед автоперезапуском",
    scope: "Задачи",
    settingKeys: ["stall_after_min"],
    description: registryDescription("stall_after_min"),
    current: () => `${getSetting("stall_after_min")} мин`,
  },
  {
    id: "step_restart",
    title: "Перезапуск зависшего шага",
    scope: "Задачи",
    settingKeys: ["max_restarts_per_window", "slot_stop_summary", "slot_stop_summary_ms"],
    description: "Сколько раз сервер может перезапустить зависший рабочий шаг за окно и сколько ждёт итог остановки перед тем, как сохранить технический снимок.",
    current: () => `${getSetting("max_restarts_per_window")} перезапуска за 2 ч; итог остановки: ${getSetting("slot_stop_summary") ? `${Math.round(Number(getSetting("slot_stop_summary_ms")) / 1000)} с` : "выключен"}`,
  },
];

function publicLimit(def: InterventionLimitDef) {
  return {
    id: def.id,
    title: def.title,
    scope: def.scope,
    description: def.description ?? "",
    settingKeys: def.settingKeys,
    group: def.settingKeys.length ? (getServerSetting(def.settingKeys[0])?.group ?? null) : null,
    current: def.current(),
    relatedMechanisms: (def.relatedMechanisms ?? []).map((id) => {
      const mechanism = INTERVENTION_MECHANISMS.find((m) => m.id === id);
      return { id, title: mechanism?.title ?? id };
    }),
  };
}

const ENABLED_FALLBACK: Record<string, boolean> = {};

function enabledOf(def: InterventionMechanismDef): boolean | null {
  if (def.settingKey) {
    try { return Boolean(getSetting(def.settingKey)); } catch { return Boolean(ENABLED_FALLBACK[def.settingKey]); }
  }
  return typeof def.enabled === "boolean" ? def.enabled : null;
}

function publicMechanism(def: InterventionMechanismDef) {
  return {
    id: def.id,
    title: def.title,
    condition: def.condition,
    scope: def.scope,
    effect: def.effect,
    category: def.category,
    settingKey: def.settingKey ?? null,
    toggleable: Boolean(def.settingKey),
    enabled: enabledOf(def),
  };
}

/** Совместимый экспорт: каталог с вычисленным состоянием. */
export function interventionMechanisms() {
  return INTERVENTION_MECHANISMS.map(publicMechanism);
}

function journalTitleMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const def of INTERVENTION_MECHANISMS) {
    map.set(def.id, def.title);
    for (const name of def.journalNames ?? []) map.set(name, def.title);
  }
  return map;
}

export function serverInterventions(scope?: string) {
  const where = scope === "chat" ? "WHERE e.chat_id IS NOT NULL AND e.task_id IS NULL" : scope === "task" ? "WHERE e.task_id IS NOT NULL" : "";
  const rows = db.prepare(`SELECT e.*,c.title chat_title,t.title task_title,
    (SELECT name FROM users WHERE role_key=e.role_key OR id=e.role_key LIMIT 1) role_name
    FROM runtime_guard_events e LEFT JOIN chats c ON c.id=e.chat_id LEFT JOIN tasks t ON t.id=e.task_id
    ${where} ORDER BY e.created_at DESC,e.rowid DESC LIMIT 200`).all() as Array<Record<string, any>>;
  const titles = journalTitleMap();
  const rawOf = (e: Record<string, any>) => String(e.guard ?? "").startsWith("serverGuidance") ? String(e.trigger ?? "") : String(e.guard ?? "");
  const unknown = new Map<string, { id: string; title: string; scope: string }>();
  for (const e of rows) {
    const raw = rawOf(e);
    if (!raw || raw === "runtime_guards" || titles.has(raw)) continue;
    if (!unknown.has(raw)) unknown.set(raw, {
      id: "guard:" + raw,
      title: raw,
      scope: e.task_id ? "Задачи" : e.chat_id ? "Чаты" : "Журнал",
    });
  }
  const extra = [...unknown.values()].map((item) => ({
    id: item.id, title: item.title,
    condition: "Срабатывание из журнала сервера — механизм ещё не описан в реестре",
    scope: item.scope,
    effect: "Запись пришла из runtime_guard_events. Добавьте описание в INTERVENTION_MECHANISMS, чтобы оно появилось здесь.",
    category: "unknown" as const,
    settingKey: null, toggleable: false, enabled: null,
  }));
  return {
    mechanisms: [...INTERVENTION_MECHANISMS.map(publicMechanism), ...extra],
    limits: INTERVENTION_LIMITS.map(publicLimit),
    coverage: "Журнал показывает последние 200 серверных подсказок и прежних срабатываний. Передано в очередь сессии не означает выполнено моделью. Переключатели меняют серверные настройки сразу; механизмы без переключателя только описаны в каталоге. Автозапуски, инструкции и наблюдатель памяти объяснены в каталоге; их отдельные журналы здесь не объединены.",
    events: rows.map((e) => {
      const raw = rawOf(e);
      return {
        id: e.id,
        title: titles.get(raw) ?? (raw && raw !== "runtime_guards" ? raw : "Подсказка сервера"),
        role: e.role_name ?? e.role_key ?? "Роль не записана",
        scope: e.task_id ? "task" : e.chat_id ? "chat" : "unknown",
        target: e.task_title ?? e.chat_title ?? e.task_id ?? e.chat_id ?? "Контекст не записан",
        createdAt: e.created_at + "Z",
        status: e.guard === "serverGuidanceQueued" ? "Передано в очередь сессии" : e.guard === "serverGuidanceFailed" ? "Не удалось передать" : "Сформировано; результат передачи не записан",
        trigger: e.trigger ?? "",
        text: e.hint_text,
      };
    }),
  };
}
