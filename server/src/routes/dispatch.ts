// Карточка 5ceda583 — мост «owner поднял ready_for_pickup на задаче без
// исполнителя» → «канонический 8-ролевой выбор → запуск через Pi».
//
// Эта обязанность НЕ ложится на /api/tasks/:id/enrich (routes/enrichment.ts):
// тот мутирует ready_for_pickup прямо в обогащении (по сути — двух
// операций в одной транзакции), да ещё и возвращает архитектора первым
// всегда. Диспетчер — отдельная ось, и здесь он делает ровно одну вещь:
// фиксирует роль и отдаёт задачу единственному Pi runtime.
//
// Что делает endpoint:
//   1. Гейты: задача активна, ready_for_pickup=1, assignee_id IS NULL.
//      Чужое назначение не сбивается (защита от подмены уже розданной
//      работы), повторный dispatch — отказ (тот же защитный мотив, что и
//      у claim).
//   2. Выбирает роль: owner_selected_role → иначе «architect»
//      (дефолт-первый, чтобы поведение не менялось для уже
//      подготовленных карточек — ровно «returns architect first» из
//      описания дефекта, но теперь через явный шаг диспетчера).
//   3. Ставит assignee_id = Pi runtime, пишет dispatched_role/at/by,
//      отправляет notification (assigned) и agent_inbox (assignment) —
//      оба шва доставки должны сработать, иначе Система задачу не
//      увидит (см. AGENT-PROTOCOL.md и логику системной автоматики:
//      notification:new → handle_task).
//   4. ready_for_pickup НЕ трогает: это ось владельца, диспетчер её
//      не двигает, и повторное поднятие флага после отмены диспетчером
//      не должно стирать чужое решение.
//
// Реализация намеренно не вызывает существующий /enrich: тот мутирует
// readiness и смешивает концерны. Этот маршрут — единственная точка
// перехода «готовая карточка без исполнителя» → «у Пи».
import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import db from "../db.js";
import { authOrApiToken } from "../auth.js";
import { logEvent } from "../agentState.js";
import { broadcastTaskEvent, broadcastToUsers } from "../ws.js";
import { ROLE_NAMES, roleTitle, roleUserId, type RoleName } from "../roleRouting.js";
import { getTaskRow, hydrateTask } from "./tasks.js";
import { startTaskFactory } from "../runtime/factoryEntry.js";

const uid = () => crypto.randomUUID();

// 8 исполнителей — по одному аккаунту на роль. Записи в users с
// role=researcher/.../designer и type=ai создаются миграцией 005; сюда
// попадает только их `id` (он же используется в assignee_id и user_id
// нотификаций/inbox/WS). Pi, который исполняет все 8 ролей одним
// рантаймом (миграция 005, role-routing.yaml → defaults: agent_pi),
// остаётся чисто внутренней механикой: наружу имя процесса не выходит,
// `assignee_id` всегда идёт на конкретного role-юзера. Это закрывает
// 14.09.2026: «В системе нет никакого „Pi“».
// Запасная роль — на случай, когда подобрать не удалось: семантика не
// ответила (Ollama недоступна) или вернула пусто. Не «роль по умолчанию
// для всех», а именно запасной вариант: до 14.09.2026 сюда попадало ВСЁ,
// и любая надиктовка уходила архитектору независимо от содержания.
const FALLBACK_DISPATCH_ROLE: RoleName = "architect";

/** Насколько уверенно подобрана роль — идёт в журнал карточки. */
export type RoleChoice = {
  role: RoleName | null;
  /** owner — выбрал владелец (owner_selected_role); machine — взяли
   *  ранее записанный machine_selected_role; semantic — подобрано по
   *  смыслу задачи после фильтра role_exclusions; fallback — подобрать
   *  не удалось, взят запасной вариант; dead — после фильтра
   *  role_exclusions кандидатов не осталось, role при этом null. */
  how: "owner" | "machine" | "semantic" | "fallback" | "dead";
  /** Близость к роли (0..1) для semantic; для остальных — null. */
  score: number | null;
  /** Отрыв от второй по близости роли: маленький отрыв означает, что
   *  выбор спорный, и владельцу стоит взглянуть. */
  margin: number | null;
};

/** Распарсить role_exclusions (TEXT, JSON-массив строк) из задачи. */
function parseRoleExclusions(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr)
      ? arr.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Выбрать роль для карточки.
 *
 * Порядок из раздела 8.3 спецификации от 14.09.2026: ручное назначение
 * владельца имеет приоритет и повторной семантической замене не
 * подлежит; иначе работает подбор по смыслу.
 *
 * Второго алгоритма выбора здесь не заводится (раздел 7): используется
 * тот же семантический матчинг по role_embeddings, что и в обогащении.
 * Детерминированный enricher сюда не подходит — он подбирает СТАРЫЕ
 * личности старой схемы, а не восемь канонических ролей, и
 * его ответ диспетчеру не на что положить.
 */
export async function pickRole(
  taskId: string,
  ownerSelected: string | null | undefined,
  machineSelected: string | null | undefined,
  roleExclusions: readonly string[] = [],
): Promise<RoleChoice> {
  // owner_selected_role валидируется на PATCH (миграция 038), здесь
  // проверка двойная — диспетчер не должен доверять колонке, если её
  // мог заполнить путь в обход роута (например, прямая правка БД).
  if (
    typeof ownerSelected === "string" &&
    (ROLE_NAMES as readonly string[]).includes(ownerSelected)
  ) {
    return {
      role: ownerSelected as RoleName,
      how: "owner",
      score: null,
      margin: null,
    };
  }

  // machine_selected_role — состоявшийся машинный выбор. Если он есть и
  // валиден, повторно гонять семантику не нужно: либо подбор сделан
  // раньше, либо его ещё не было и сейчас сделаем ниже.
  if (
    typeof machineSelected === "string" &&
    (ROLE_NAMES as readonly string[]).includes(machineSelected)
  ) {
    return {
      role: machineSelected as RoleName,
      how: "machine",
      score: null,
      margin: null,
    };
  }

  try {
    // ignoreGate: гейт эскалаций закрыт, пока эскалаций нет вовсе, а
    // другого источника роли у диспетчера не существует — с закрытым
    // гейтом он вечно ставил бы запасной вариант.
    // topK=8: просим все роли разом, чтобы потом отфильтровать exclusions
    // и взять первого подходящего.
    const { semanticEnrich } = await import("../lib/semanticEnrich.js");
    const result = await semanticEnrich(taskId, { topK: 8, ignoreGate: true });
    const exclusionSet = new Set(roleExclusions);
    const candidates = result.matched.filter(
      (m) =>
        (ROLE_NAMES as readonly string[]).includes(m.role) &&
        !exclusionSet.has(m.role),
    );
    if (candidates.length > 0) {
      const [top, second] = candidates;
      return {
        role: top.role as RoleName,
        how: "semantic",
        score: top.score,
        margin: second ? top.score - second.score : null,
      };
    }
    // Кандидаты кончились после фильтра — все роли либо не вернулись
    // семантикой, либо в exclusions. Это тупик, не fallback.
    if (exclusionSet.size > 0 && result.matched.length > 0) {
      return {
        role: null,
        how: "dead",
        score: null,
        margin: null,
      };
    }
  } catch (err) {
    // Подбор — улучшение, а не условие запуска. Модель эмбеддингов
    // недоступна — работа всё равно должна уехать исполнителю, пусть и
    // с запасной ролью.
    console.warn(`подбор роли для ${taskId} не удался:`, err);
  }

  return {
    role: FALLBACK_DISPATCH_ROLE,
    how: "fallback",
    score: null,
    margin: null,
  };
}

/** Человеческие имена ролей — владелец читает ленту, а не наши
 *  идентификаторы. Порядок и состав — раздел 4.2 спецификации. */
/** Строка для ленты: какая роль и почему именно она. */
export function roleChoiceNoteRu(choice: RoleChoice): string {
  if (choice.how === "dead" || choice.role === null) {
    // Достижимо только при how="dead". Возвращаем осмысленный текст для
    // ленты — отдельная ветка нужна, чтобы «имя» не упало на null.
    return "Подобрать роль не удалось — все кандидаты исключены.";
  }
  const имя = roleTitle(choice.role);
  if (choice.how === "owner") {
    return `Роль «${имя}» — выбрана вами.`;
  }
  if (choice.how === "fallback") {
    return `Роль «${имя}» — подобрать по смыслу не вышло, взял запасной вариант.`;
  }
  // machine / semantic — один текст: «подобрана автоматически». Для
  // machine дополнительно отметим, что подбор был сделан раньше
  // диспетчером (а не здесь и сейчас).
  if (choice.how === "machine") {
    return `Роль «${имя}» — подобрана автоматически.`;
  }
  // Маленький отрыв от второй роли означает, что выбор спорный: две роли
  // подошли почти одинаково. Владельцу стоит взглянуть, поэтому говорим
  // об этом прямо, а не прячем за числом.
  const спорно =
    choice.margin !== null && choice.margin < 0.03
      ? " Выбор неочевидный — рядом стояла другая роль, посмотрите, если важно."
      : "";
  return `Роль «${имя}» — подобрана автоматически.${спорно}`;
}

/**
 * MAK-68: единая точка входа для запуска задачи через план из одного шага.
 * Сводит девять прежних входов (флаг готовности, /dispatch, /run, «✓ Идёт»,
 * автоприём, родитель-после-детей, следующая в очереди, диагностические
 * карточки, повторная раздача после блокировки, запуск по расписанию) к
 * одному пути — `startSingleExecutorPlan` из `task-collaboration-plans.ts`.
 *
 * Поведение по гейтам:
 *  - `assignee_id` уже есть → `skipped-assignee`: чужую работу не трогаем,
 *    «задача уже в работе»;
 *  - у задачи уже есть draft/approved план → `skipped-plan`: смена схемы
 *    через отдельные эндпоинты, не ломаем чужой draft;
 *  - у задачи есть хотя бы один шаг в `subtasks` → `skipped-has-steps`:
 *    такая карточка исполняется своим планом из шагов (см. ниже).
 *  - иначе подбираем роль (тот же `pickRole`, что и в `dispatchTaskToPi`)
 *    и зовём `startSingleExecutorPlan(taskId, actorId, { roleKey, system })`.
 *
 * Возврат — `{ ok, reason, ... }`: `ok=true` только когда стартовали узел;
 * `skipped-*` идемпотентны (вызывающий код не должен считать их ошибкой).
 * `failed` означает отказ `startSingleExecutorPlan` (manual при system=true,
 * 409 «гонка», 400 «неизвестная роль»); в ленте карточки остаётся след.
 */
export type TryStartOutcome =
  | { ok: true; reason: "started"; role: string; planId: string; subtaskId: string; runId: string }
  | {
      ok: true;
      reason:
        | "skipped-assignee"
        | "skipped-plan"
        | "skipped-inactive"
        | "skipped-parent-plan"
        | "skipped-has-steps"
        | "skipped-active"
        | "skipped-no-template";
    }
  | { ok: false; reason: "failed"; code: number; error: string };

/** Есть ли у кого-то из предков карточки план совместной работы (черновик
 *  или утверждённый). Такой план сам решает, когда запускать дочерние. */
export function ancestorHasPlan(taskId: string): boolean {
  const row = db.prepare(
    `WITH RECURSIVE up(id, parent_id, depth) AS (
       SELECT id, parent_id, 0 FROM tasks WHERE id = ?
       UNION ALL
       SELECT t.id, t.parent_id, up.depth + 1 FROM tasks t JOIN up ON t.id = up.parent_id WHERE up.depth < 32
     )
     SELECT 1 FROM up JOIN task_collaboration_plans p ON p.task_id = up.id
      WHERE up.depth > 0 AND p.status IN ('draft','approved') LIMIT 1`,
  ).get(taskId);
  return Boolean(row);
}

export async function tryStartSingleExecutorPlan(
  taskId: string,
  actorId: string,
  opts: { system?: boolean; manualStart?: boolean; template?: string } = {},
): Promise<TryStartOutcome> {
  // Этап 2: тонкий deprecated-шим над фабрикой. Планы и роли здесь больше не
  // выбираются и не создаются; всё решает startTaskFactory и шаблоны фабрики.
  // Автоматического выбора шаблона больше нет: без manualStart и явного
  // шаблона запуск не делается (решение владельца 20.12.2026).
  if (!opts.manualStart) return { ok: true, reason: "skipped-no-template" };
  const outcome = await startTaskFactory({
    taskId,
    entry: "manual-executor",
    actorId,
    manualStart: true,
    system: opts.system === true,
    template: opts.template,
  });
  if (!outcome.ok) {
    if (outcome.reason === "active") return { ok: true, reason: "skipped-active" };
    if (outcome.reason === "skipped") return { ok: true, reason: "skipped-inactive" };
    return { ok: false, reason: "failed", code: outcome.code ?? 500, error: outcome.error };
  }
  return {
    ok: true,
    reason: "started",
    role: "factory",
    planId: "",
    subtaskId: "",
    runId: outcome.runId,
  };
}

/**
 * Приём любой новой задачи — не только надиктованной.
 *
 * Владелец 14.09.2026: «исполнитель подбирается сразу при создании ЛЮБОЙ
 * задачи ЛЮБЫМ способом; в ручном режиме она показывается мне, в
 * автоматическом — улетает в работу; регулятором выступает флаг».
 *
 * До этого подбор и отдача висели ТОЛЬКО на конвейере надиктовки: задача,
 * заведённая руками, исполнителя не получала вовсе, а после поднятия флага
 * всё равно стояла, пока владелец не нажимал «отдать в работу» отдельно.
 * Тумблер режима на неё не влиял никак. Разделение было случайным —
 * автоматику писали внутри голосового конвейера, и она осталась его частью.
 *
 * Здесь подбор пишется в owner_selected_role: это же поле владелец правит
 * руками, и оно уже имеет приоритет в pickRole. То есть предложение видно
 * до флага, заменяется одним движением, а согласие ничего делать не
 * требует. Ленту это не обманывает — там пишется, что роль подобрана по
 * смыслу, а не выбрана владельцем.
 *
 * Роль НЕ трогается, если владелец уже выбрал её сам или если исполнитель
 * уже назначен: чужое решение диспетчер не переписывает.
 */
export async function applyIntakeToNewTask(
  taskId: string,
  actorId: string,
): Promise<void> {
  // Режим — настройка ВЛАДЕЛЬЦА, а не того, кто завёл карточку. Читать его
  // у создателя было ошибкой: задачу может завести агент или внешний вызов,
  // и у них всегда стоит ручной режим по умолчанию. Владелец включил
  // автоматический — значит система работает автоматически, кто бы задачу
  // ни создал (поймано на живом прогоне 14.09.2026: у владельца стоял
  // «Автомат», а заведённая мной карточка осталась ждать флага).
  const ownerRow = db
    .prepare(
      "SELECT id, task_intake_mode FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1",
    )
    .get() as { id: string; task_intake_mode?: string } | undefined;
  if (!ownerRow) return;
  const ownerId = ownerRow.id;
  const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as any;
  if (!task || task.status !== "active") return;
  // Карточка-шаблон расписания сама не исполняется (владелец 05.12.2026):
  // работу делает вхождение, которое создаёт планировщик.
  if (task.routine_rule_kind) return;
  // Родитель-контейнер сам не исполняется (раздел 6.3): работу делают дети.
  const hasChildren = (
    db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE parent_id = ?").get(taskId) as any
  )?.n;
  if (hasChildren) return;
  // Назначенный исполнитель раньше означал полный выход — и карточка,
  // заведённая сразу с исполнителем, проходила мимо приёма целиком: без
  // флага, а значит и без возможности взять её в работу. Чужое назначение
  // мы по-прежнему не трогаем, но это про подбор роли и раздачу; режим
  // владельца должен действовать одинаково, кем бы карточка ни была
  // заведена и с исполнителем она или без.
  const assigneeAlreadySet = Boolean(task.assignee_id);

  // Владелец 19.09.2026: автоназначение роли привязано к «СИСТЕМЕ».
  // Выключен — назначать некому и незачем (никого не разбудят); тогда
  // карточка не получает ни подбора роли, ни раздачи, только флаг
  // (если режим автоматический), чтобы её взяли руками.
  const { unitState } = await import("./agent-service.js");
  const alarmOn = (await unitState()).active;

  // Тот же подбор, что у Помощника владельца (23.09.2026): модель читает карточку и
  // говорит, кто её делает, почему и где. Личное дело остаётся владельцу —
  // без флага и раздачи, как у постановки Помощника владельца.
  const exclusions = parseRoleExclusions(task.role_exclusions);
  let modelPick: Awaited<ReturnType<typeof import("./ai.js").pickRoleByModel>> = null;
  if (!assigneeAlreadySet && !task.owner_selected_role) {
    const { pickRoleByModel } = await import("./ai.js");
    const steps = (
      db
        .prepare("SELECT title FROM subtasks WHERE task_id = ? ORDER BY position")
        .all(taskId) as Array<{ title: string }>
    ).map((r) => r.title);
    modelPick = await pickRoleByModel(
      { title: task.title ?? "", description: task.description, subtasks: steps },
      ownerId,
    );
    if (modelPick?.where === "личное") {
      db.prepare(
        "UPDATE tasks SET assignee_id = ?, updated_at = datetime('now') WHERE id = ? AND assignee_id IS NULL",
      ).run(ownerId, taskId);
      logEvent({
        taskId,
        actorId: null,
        kind: "role_choice",
        field: "assignee_id",
        toValue: "Личное дело — делаете вы, агентам не отдаётся.",
      });
      return;
    }
    if (modelPick?.where) {
      const { whereLine } = await import("../lib/ownerDraft.js");
      db.prepare(
        `UPDATE tasks
            SET description = CASE WHEN description IS NULL OR description = ''
                                   THEN ? ELSE description || char(10) || char(10) || ? END
          WHERE id = ?`,
      ).run(whereLine(modelPick.where), whereLine(modelPick.where), taskId);
    }
  }

  if (
    alarmOn &&
    !assigneeAlreadySet &&
    !task.owner_selected_role &&
    modelPick?.role &&
    !exclusions.includes(modelPick.role)
  ) {
    db.prepare(
      `UPDATE tasks SET machine_selected_role = ?, updated_at = datetime('now')
        WHERE id = ? AND assignee_id IS NULL`,
    ).run(modelPick.role, taskId);
    const reason = modelPick.roleReason ? ` — ${modelPick.roleReason}` : "";
    logEvent({
      taskId,
      actorId: null,
      kind: "role_choice",
      field: "machine_selected_role",
      toValue: `Роль «${roleTitle(modelPick.role)}» подобрана по сути работы${reason}.`,
    });
  } else if (alarmOn && !assigneeAlreadySet && !task.owner_selected_role) {
    // Подбираем роль и пишем в machine_selected_role. Роутер НИКОГДА не
    // пишет в owner_selected_role — это поле только владельца
    // (см. taskflow-pipeline-head-plan.md, шаг 1).
    const choice = await pickRole(
      taskId,
      task.owner_selected_role,
      task.machine_selected_role,
      exclusions,
    );
    if (choice.how === "dead" || choice.role === null) {
      // Кандидатов нет — задача в тупике. Планировщик (шаг 4) увидит
      // block_type='dead' и пришлёт владельцу уведомление.
      db.prepare(
        `UPDATE tasks
            SET block_type = 'dead',
                blocked_reason = ?,
                updated_at = datetime('now')
          WHERE id = ? AND assignee_id IS NULL`,
      ).run(
        "при создании: нет кандидатов — все роли либо не подошли, либо исключены",
        taskId,
      );
      logEvent({
        taskId,
        actorId: null,
        kind: "field_changed",
        field: "block_type",
        toValue: "dead",
      });
    } else {
      db.prepare(
        `UPDATE tasks SET machine_selected_role = ?, updated_at = datetime('now')
          WHERE id = ? AND assignee_id IS NULL`,
      ).run(choice.role, taskId);
      logEvent({
        taskId,
        actorId: null,
        kind: "field_changed",
        field: "machine_selected_role",
        toValue: roleChoiceNoteRu(choice),
      });
    }
  }

  const mode = ownerRow.task_intake_mode;
  // Ручной режим на этом и останавливается: задача с предложенным
  // исполнителем ждёт владельца. Взять её всё равно нельзя — claim
  // требует флага.
  if (mode !== "automatic") return;

  // Владелец 30.09.2026: если карточке уже предложен план совместной работы
  // (draft, ждёт решения владельца) — не отдавать её тут же одному
  // исполнителю. Раньше план и обычная раздача гонялись наперегонки: план
  // просто предложение, а раздача синхронная и срабатывала первой — план
  // так и висел неутверждённым черновиком рядом с уже занятой карточкой
  // (прецедент: «Добавить бейдж…», T03 предложен, но раздача забрала
  // карточку одному дизайнеру раньше, чем владелец успел решить). Теперь
  // ровно один из двух путей: «Утвердить план»
  // (/collaboration-plans/:id/approve) или «Запустить исполнителя» (тот же
  // PATCH ready_for_pickup, что и раньше, см. routes/tasks.ts) — выбор
  // одного гасит другой (approve требует status='draft'; ручной запуск
  // сам переводит план в 'superseded').
  const pendingPlan = db
    .prepare("SELECT 1 FROM task_collaboration_plans WHERE task_id = ? AND status = 'draft'")
    .get(taskId);
  if (pendingPlan) return;

  const flagged = db.prepare(
    `UPDATE tasks
        SET ready_for_pickup = 1,
            ready_set_at = datetime('now'),
            ready_set_by = ?,
            updated_at = datetime('now')
      WHERE id = ? AND ready_for_pickup = 0`,
  ).run(ownerId, taskId);
  // Раньше флаг здесь ставился молча — в ленте не было видно, когда и кем
  // карточка отмечена готовой. Ставит его система, не владелец.
  if (flagged.changes > 0) {
    logEvent({
      taskId,
      actorId: null,
      kind: "ready_flag_changed",
      field: "ready_for_pickup",
      fromValue: "0",
      toValue: "1",
    });
  }
  // Автоматической раздачи здесь больше нет: фабрика стартует только с
  // явным шаблоном, а флаг готовности её не запускает (решение владельца
  // 20.12.2026).
}

/**
 * Родитель со СВОИМИ пунктами тоже исполняется — после дочерних.
 *
 * Владелец 22.09.2026: помощник владельца завёл родителя с двумя дочерними и пунктом
 * у самого родителя («проверить интеграцию…»). Приём флаг родителю не
 * ставит (он контейнер, см. applyIntakeToNewTask), и пункт некому было
 * выполнить — владелец поднял флаг руками, когда обе дочерние сдали работу.
 * Теперь это делает сервер: как только ВСЕ дочерние на проверке или
 * закрыты, а у родителя есть невыполненные пункты, родитель получает флаг
 * и уходит исполнителю — тем же путём, что и при создании.
 *
 * Только в автоматическом режиме: в ручном флаг — решение владельца.
 * Родитель без своих пунктов не трогается: делать ему нечего, он сам уйдёт
 * на проверку сводкой, когда дочерние закроют (routes/tasks.ts).
 *
 * Вызывается после каждого перехода дочерней в review / completed. Не
 * бросает: это следствие чужого перехода, а не его часть.
 */
export async function admitParentAfterChildren(
  childTaskId: string,
): Promise<boolean> {
  const child = db
    .prepare("SELECT parent_id FROM tasks WHERE id = ?")
    .get(childTaskId) as { parent_id: string | null } | undefined;
  const parentId = child?.parent_id;
  if (!parentId) return false;

  const ownerRow = db
    .prepare(
      "SELECT id, task_intake_mode FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1",
    )
    .get() as { id: string; task_intake_mode?: string } | undefined;
  if (!ownerRow || ownerRow.task_intake_mode !== "automatic") return false;

  const parent = db
    .prepare(
      "SELECT id, status, ready_for_pickup, agent_state, assignee_id FROM tasks WHERE id = ?",
    )
    .get(parentId) as
    | {
        id: string;
        status: string;
        ready_for_pickup: number | null;
        agent_state: string | null;
        assignee_id: string | null;
      }
    | undefined;
  if (!parent || parent.status !== "active") return false;
  if ((parent.ready_for_pickup ?? 0) === 1 || parent.agent_state) return false;
  // Родитель — личное дело владельца: его пункты делает он сам.
  if (parent.assignee_id === ownerRow.id) return false;

  const openSteps = (
    db
      .prepare("SELECT COUNT(*) AS n FROM subtasks WHERE task_id = ? AND done = 0")
      .get(parentId) as { n: number }
  ).n;
  if (!openSteps) return false;

  const children = db
    .prepare("SELECT status, agent_state FROM tasks WHERE parent_id = ?")
    .all(parentId) as Array<{ status: string; agent_state: string | null }>;
  const allSubmitted =
    children.length > 0 &&
    children.every((c) => c.status === "completed" || c.agent_state === "review");
  if (!allSubmitted) return false;

  const raised = db.transaction(() => {
    const r = db
      .prepare(
        `UPDATE tasks
            SET ready_for_pickup = 1,
                ready_set_at = datetime('now'),
                ready_set_by = ?,
                updated_at = datetime('now')
          WHERE id = ? AND ready_for_pickup = 0`,
      )
      .run(ownerRow.id, parentId);
    if (r.changes > 0) {
      logEvent({
        taskId: parentId,
        actorId: null,
        kind: "ready_flag_changed",
        field: "ready_for_pickup",
        fromValue: "0",
        toValue: "1",
      });
    }
    return r.changes > 0;
  })();
  if (!raised) return false;

  // Автоматического запуска родителя больше нет: флаг готовности только
  // отмечает карточку, фабрику запускает явный шаблон (решение владельца
  // 20.12.2026).
  return true;
}
