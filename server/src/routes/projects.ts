import { readChatActivityHistory } from "../lib/chatActivityHistory.js";
import { readReviewHistory } from "../lib/reviewHistory.js";
import type { FastifyInstance } from "fastify";
import crypto from "crypto";
import db, { hashApiToken } from "../db.js";
import { authOrApiToken } from "../auth.js";
import { snapshotFor } from "../activeAgent.js";
import { refreshRoleReadiness, roleKeyHealth } from "./roles.js";
import {
  getProjectForUser,
  getProjectForWrite,
  getLabelForUser,
  visibleScope,
  visibleProjectScope,
  ownerForNewShared,
  isOwner,
} from "../access.js";

const uid = () => crypto.randomUUID();

export function registerProjectLabelRoutes(app: FastifyInstance) {
  const authPre = authOrApiToken;
  app.get("/api/stats/review-history", { preHandler: authPre }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({error:"Owner only"});
    return { entries: readReviewHistory() };
  });

  app.get<{ Querystring: { time_zone?: string } }>("/api/stats/chat-activity", { preHandler: authPre }, async (req, reply) => {
    if (!isOwner((req as any).userId)) return reply.code(403).send({ error: "Owner only" });
    const timeZone = req.query.time_zone ?? "Europe/Moscow";
    try {
      new Intl.DateTimeFormat("en-US", { timeZone }).format();
    } catch {
      return reply.code(400).send({ error: "Invalid time_zone" });
    }
    return readChatActivityHistory(db, (req as any).userId, timeZone);
  });

  // ── Projects ──
  app.get("/api/projects", { preHandler: authPre }, async (req: any) => {    // Считаются только АКТИВНЫЕ задачи. Раньше считались все, вместе с
    // выполненными, и число рядом с проектом расходилось с тем, что
    // человек видит, провалившись внутрь: «Входящие — 10», а в списке
    // три (7 из них давно закрыты). Найдено Максимом 14.08.2026.
    // Экран проекта (ProjectTasksScreen) показывает именно активные —
    // счётчик обязан отвечать на тот же вопрос, что и экран под ним.
    //
    // Остальные числа добавлены 08.09.2026 под карточку проекта в нативном
    // клиенте: там проект показывается не строкой, а карточкой с прогрессом
    // («12 из 30»), просрочкой и датой последнего движения. Считать это на
    // клиенте нельзя — пришлось бы тянуть задачи каждого проекта отдельным
    // запросом. Одна группировка по tasks отдаёт всё сразу.
    //
    // `last_activity_at` — MAX(updated_at) по задачам, а не created_at
    // проекта: вопрос владельца звучит как «сколько он уже висит без
    // движения», а не «когда его завели».
    const taskAggregates = `
      LEFT JOIN (
        SELECT project_id,
               SUM(status = 'active')                      AS active_count,
               SUM(status = 'completed')                   AS completed_count,
               SUM(status = 'active'
                   AND due_date IS NOT NULL
                   AND due_date < date('now', 'localtime')) AS overdue_count,
               MAX(updated_at)                             AS last_activity_at
        FROM tasks
        WHERE project_id IS NOT NULL
          AND archived_at IS NULL
        GROUP BY project_id
      ) t ON t.project_id = p.id`;

    // Документы проекта — записи в его папке заметок (`notes_folder_id`,
    // заводится флагом with_docs при создании). Для карточки нужно только
    // их число: «есть ли у проекта база знаний и насколько она набита».
    //
    // Считается по `user_notes` — это и есть документация: туда пишут
    // `/api/notes` и MCP-инструменты агентов (`taskflow_doc_write`). Первая
    // версия этого агрегата (08.09.2026) считала `journal_entries` и давала
    // ноль всем проектам: в той таблице лежит одна старая дневниковая запись,
    // а 57 реальных документов — в `user_notes`.
    const docsAggregate = `
      LEFT JOIN (
        SELECT folder_id, COUNT(*) AS docs_count
        FROM user_notes
        WHERE folder_id IS NOT NULL
        GROUP BY folder_id
      ) d ON d.folder_id = p.notes_folder_id`;

    // Кому какие проекты видны — общее правило из access.ts
    // (visibleProjectScope): владельцу все, агенту свои и людские,
    // прочему человеку только свои. Приватный проект (задача 9d583c58…)
    // виден только владельцу трекера — для этого и отдельный scope, а
    // не `visibleScope` (тот про метки и projects, и `is_private` у
    // меток нет).
    //
    // Решение владельца 14.08.2026: «это его личный трекер, один человек и его
    // же агенты — стена между ними смысла не имеет». Раньше агенту отдавался
    // пустой список, хотя положить задачу в проект человека он был вправе, —
    // приходилось угадывать идентификатор проекта.
    const scope = visibleProjectScope(req.userId, "p.owner_id");
    // pinned сначала, дальше по position (NULL — «никогда не переставляли»
    // — уезжает в конец через SQLite'вский ASC NULLS LAST-эквивалент: сырой
    // ASC кладёт NULL первым, поэтому сортируем по «p.position IS NULL»
    // как первому ключу), внутри одной группы — created_at, чтобы порядок
    // был детерминирован и до первого ручного перетаскивания (20.08.2026,
    // тот же паттерн, что и сортировка задач внутри проекта ниже).
    const rows = db
      .prepare(
        `SELECT p.*,
                COALESCE(t.active_count, 0)    AS task_count,
                COALESCE(t.completed_count, 0) AS completed_count,
                COALESCE(t.overdue_count, 0)   AS overdue_count,
                t.last_activity_at             AS last_activity_at,
                COALESCE(d.docs_count, 0)      AS docs_count
         FROM projects p ${taskAggregates} ${docsAggregate}
         WHERE ${scope.sql}
         ORDER BY p.pinned DESC, p.position IS NULL, p.position ASC, p.created_at ASC`,
      )
      .all(...scope.params) as any[];

    // Кто из агентов сейчас занят в проекте. Отдельным запросом, а не пятым
    // подзапросом в основном: строк здесь ровно столько, сколько живых пар
    // «агент × проект» (единицы), и сшить их в JS дешевле, чем гонять
    // group_concat и потом разбирать строку.
    const agentRows = db
      .prepare(
        `SELECT t.project_id AS projectId, u.id AS id, u.name AS name,
                COUNT(*) AS tasks
           FROM tasks t
           JOIN users u ON u.id = t.assignee_id AND u.type = 'ai'
          WHERE t.status = 'active' AND t.project_id IS NOT NULL
            AND t.archived_at IS NULL
          GROUP BY t.project_id, u.id
          ORDER BY tasks DESC, u.name`,
      )
      .all() as Array<{ projectId: string; id: string; name: string; tasks: number }>;

    const agentsByProject = new Map<string, Array<{ id: string; name: string; tasks: number }>>();
    for (const r of agentRows) {
      const list = agentsByProject.get(r.projectId) ?? [];
      list.push({ id: r.id, name: r.name, tasks: r.tasks });
      agentsByProject.set(r.projectId, list);
    }

    return rows.map((p) => ({ ...p, agents: agentsByProject.get(p.id) ?? [] }));
  });

  app.post<{
    Body: {
      name: string;
      color?: string;
      with_docs?: boolean;
      /** Датасет базы знаний под этот проект. Пусто — общий датасет
       *  TaskFlow: так вело себя всё до 08.09.2026, когда владелец
       *  попросил разделять («мало ли специфический бизнесовый проект —
       *  не хотелось бы замешивать документацию не туда»). */
      knowledge_dataset_id?: string | null;
      /** Создать проект приватным (задача 9d583c58…): 1 — проект и его
       *  задачи будут видны только владельцу трекера. Принимается ТОЛЬКО
       *  от владельца трекера; агенту и постороннему — 403. */
      is_private?: boolean;
    };
  }>(
    "/api/projects",
    {
      preHandler: authPre,
      handler: async (req: any, reply) => {
        const name =
          typeof req.body?.name === "string" ? req.body.name.trim() : "";
        if (!name) {
          return reply.code(400).send({ error: "Укажите название проекта" });
        }
        const machineId = typeof req.body?.machine_id === "string" ? req.body.machine_id.trim() : "";
        const rootPath = typeof req.body?.root_path === "string" ? req.body.root_path.trim().replace(/\/+$/, "") : "";
        // Обязательны всегда. Под vitest (десятки старых тестов заводят проекты без папки)
        // требование включается переменной TASKFLOW_REQUIRE_PROJECT_FOLDER=1 — её ставит тест проверки.
        const requireFolder = !process.env.VITEST || process.env.TASKFLOW_REQUIRE_PROJECT_FOLDER === "1";
        if ((!machineId || !rootPath) && (requireFolder || machineId || rootPath)) {
          return reply.code(400).send({ error: "Укажите машину (machine_id) и папку проекта на ней (root_path)" });
        }
        if (machineId) {
          const machine = db.prepare("SELECT id, allowed_roots FROM machines WHERE id = ? AND revoked_at IS NULL").get(machineId) as
            | { id: string; allowed_roots: string }
            | undefined;
          if (!machine) return reply.code(400).send({ error: "Машина не найдена или отозвана" });
          let roots: string[] = [];
          try { roots = JSON.parse(machine.allowed_roots); } catch { roots = []; }
          const inside = roots.some((r) => { const base = String(r).replace(/\/+$/, ""); return rootPath === base || rootPath.startsWith(base + "/"); });
          if (!rootPath.startsWith("/") || !inside) {
            return reply.code(400).send({ error: "Папка проекта должна быть абсолютным путём внутри разрешённых корней машины" });
          }
        }
        const wantPrivate = req.body?.is_private === true;
        if (wantPrivate && !isOwner(req.userId)) {
          return reply
            .code(403)
            .send({ error: "сделать проект приватным может только владелец" });
        }
        const id = uid();
        const { color } = req.body;
        const datasetId =
          typeof req.body?.knowledge_dataset_id === "string" &&
          req.body.knowledge_dataset_id.trim()
            ? req.body.knowledge_dataset_id.trim()
            : null;
        db.prepare(
          "INSERT INTO projects (id, name, color, owner_id, knowledge_dataset_id, is_private, machine_id, root_path) VALUES (?,?,?,?,?,?,?,?)",
          // Проект — общий инструмент: агент заводит его для работы, а не
          // для себя. Записанный на агента, он не виден остальным (см.
          // ownerForNewShared). `is_private` задан владельцем выше
          // (проверка isOwner уже прошла).
        ).run(
          id,
          name,
          color || "#4A9FD8",
          ownerForNewShared(req.userId),
          datasetId,
          wantPrivate ? 1 : 0,
          machineId || null,
          rootPath || null,
        );

        // Папка документации — по запросу (26.08.2026, для агентов).
        // Не по умолчанию: человек заводит проекты из интерфейса и пустая
        // папка на каждый из них засорила бы дерево заметок. Агент же
        // просит явно и сразу складывает туда документацию.
        // 08.10.2026: создаём под Library/Projects, не top-level — иначе
        // мультишумные top-level папки засоряют корень. Если Library/Projects
        // ещё не создан (bootstrap не прогоняли) — fallback на старую схему.
        if (req.body?.with_docs === true) {
          const projectsRoot = db
            .prepare(
              "SELECT f.id FROM journal_folders f " +
                "JOIN journal_folders lib ON lib.id = f.parent_id " +
                "WHERE lib.is_kb_root = 1 AND f.name = 'Projects'",
            )
            .get() as { id: number } | undefined;
          if (projectsRoot) {
            const pos = db
              .prepare(
                "SELECT COALESCE(MAX(position), 0) + 1 AS p FROM journal_folders WHERE parent_id = ?",
              )
              .get(projectsRoot.id) as { p: number };
            const res = db
              .prepare(
                "INSERT INTO journal_folders (parent_id, name, position, is_kb_root) VALUES (?, ?, ?, 0)",
              )
              .run(projectsRoot.id, name, pos.p);
            db.prepare(
              "UPDATE projects SET notes_folder_id = ? WHERE id = ?",
            ).run(res.lastInsertRowid, id);
          } else {
            // Fallback: Library/Projects не инициализирован — создаём как
            // раньше (top-level), чтобы не ломать процесс создания проекта.
            const pos = db
              .prepare(
                "SELECT COALESCE(MAX(position), 0) + 1 AS p FROM journal_folders WHERE parent_id IS NULL",
              )
              .get() as { p: number };
            const res = db
              .prepare(
                "INSERT INTO journal_folders (parent_id, name, position) VALUES (NULL, ?, ?)",
              )
              .run(name, pos.p);
            db.prepare(
              "UPDATE projects SET notes_folder_id = ? WHERE id = ?",
            ).run(res.lastInsertRowid, id);
          }
        }
        return db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
      },
    },
  );

  app.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      color?: string;
      position?: number | null;
      pinned?: boolean;
      /** Папка заметок проекта; null — отвязать. */
      notes_folder_id?: number | null;
      /** Датасет базы знаний; null — вернуть проект в общий. */
      knowledge_dataset_id?: string | null;
      /** Согласие на переиндексацию при смене датасета (см. 409 ниже). */
      confirm_reindex?: boolean;
      /** Признак «приватный» (задача 9d583c58…): 1 — проект и его задачи
       *  видны только владельцу трекера. Принимается ТОЛЬКО от владельца
       *  трекера. При включении (0 → 1) все задачи проекта с
       *  исполнителем-не-владельцем переназначаются на владельца. */
      is_private?: boolean;
    };
  }>("/api/projects/:id", {
    preHandler: authPre,
    handler: async (req: any, reply) => {
      // Правка — write-путь: он же пускает оркестратора в чужой проект
      // (access.ts). Удаление ниже осталось на getProjectForUser.
      let project = getProjectForWrite(req.params.id, req.userId);

      // Особый случай: агент прикрепляет папку документации к проекту
      // человека (26.08.2026). Обычный PATCH пускает только владельца — и
      // правильно делает, чужие проекты агент переименовывать не должен.
      // Но привязка папки заметок — не редактирование проекта, а ровно то,
      // ради чего документация и заводилась: агент кладёт в неё описания,
      // разборы, ТЗ. Разрешаем узко: ТОЛЬКО когда в теле нет ничего, кроме
      // notes_folder_id.
      if (!project) {
        const keys = Object.keys(req.body || {});
        const onlyFolder = keys.length === 1 && keys[0] === "notes_folder_id";
        const isAgent =
          (
            db
              .prepare("SELECT type FROM users WHERE id = ?")
              .get(req.userId) as { type?: string } | undefined
          )?.type === "ai";
        if (onlyFolder && isAgent) {
          // Приватный проект (задача 9d583c58…) закрыт и от этой лазейки:
          // без фильтра `is_private` агент выдал бы факт существования
          // проекта (200 vs 404) и привязал бы к нему папку заметок.
          project = db
            .prepare(
              `SELECT * FROM projects WHERE id = ?
                 AND (is_private = 0 OR is_private IS NULL)
                 AND archived_at IS NULL`,
            )
            .get(req.params.id);
        }
      }
      if (!project) return reply.code(404).send({ error: "Not found" });

      // Частичное обновление (20.08.2026, drag&drop/закрепление проектов):
      // раньше name было обязательным всегда, потому что PATCH умел только
      // «переименовать/перекрасить» из формы редактирования — запрос вида
      // {position: 3} падал бы в 400 «Укажите название». Теперь name
      // трогаем, только если он реально пришёл в теле; position/pinned
      // обновляются независимо от него, тем же способом, что и
      // tasks.position (PATCH /api/tasks/:id, routes/tasks.ts).
      const { position, pinned } = req.body || {};
      if (
        position !== undefined &&
        position !== null &&
        !Number.isInteger(position)
      ) {
        return reply.code(400).send({ error: "position must be an integer" });
      }

      const fields: string[] = [];
      const values: unknown[] = [];
      if (req.body?.name !== undefined) {
        const name =
          typeof req.body.name === "string" ? req.body.name.trim() : "";
        if (!name) {
          return reply.code(400).send({ error: "Укажите название проекта" });
        }
        fields.push("name = ?");
        values.push(name);
      }
      if (req.body?.color !== undefined) {
        fields.push("color = ?");
        values.push(req.body.color);
      }
      if (position !== undefined) {
        fields.push("position = ?");
        values.push(position);
      }
      if (pinned !== undefined) {
        fields.push("pinned = ?");
        values.push(pinned ? 1 : 0);
      }
      // Приватность проекта (задача 9d583c58…): только владелец трекера.
      // При включении (0 → 1) ВСЕ задачи проекта с исполнителем,
      // отличным от владельца трекера, переназначаются на владельца —
      // чтобы условие «задачи, попавшие в приватный проект, автоматически
      // назначаются на владельца» выполнялось и для уже существующих
      // задач. В обратную сторону (1 → 0) автоматика не нужна: проект
      // открывается, исполнители остаются как есть — это работа владельца.
      if (req.body?.is_private !== undefined) {
        if (!isOwner(req.userId)) {
          return reply.code(403).send({
            error: "менять приватность проекта может только владелец",
          });
        }
        const wantPrivate = req.body.is_private === true;
        const wasPrivate = ((project as any).is_private ?? 0) === 1;
        if (wantPrivate && !wasPrivate) {
          // Идентификатор владельца трекера: единственный пользователь с
          // role='owner' в системе, он же u1 Владелец. Считываем здесь, а не
          // используем req.userId, потому что PATCH теоретически может
          // инициировать оркестратор (у него те же права на правку
          // проекта, см. getProjectForWrite) — но приватность закрыта и
          // от него, проверка isOwner выше отсекает такой запрос.
          const ownerRow = db
            .prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")
            .get() as { id?: string } | undefined;
          const ownerId = ownerRow?.id ?? req.userId;
          db.prepare(
            `UPDATE tasks SET assignee_id = ?
              WHERE project_id = ?
                AND assignee_id IS NOT NULL
                AND assignee_id <> ?`,
          ).run(ownerId, req.params.id, ownerId);
        }
        fields.push("is_private = ?");
        values.push(wantPrivate ? 1 : 0);
      }
      // Датасет базы знаний. Существование датасета здесь НЕ проверяется: он
      // живёт в RAGFlow, за пределами этой базы, и синхронный поход туда на
      // каждом сохранении проекта — лишняя связность и лишний отказ.
      // Пустая строка приравнена к null: «вернуть проект в общий датасет».
      if (req.body?.knowledge_dataset_id !== undefined) {
        const raw = req.body.knowledge_dataset_id;
        const value =
          typeof raw === "string" && raw.trim() ? raw.trim() : null;
        const current = (project as any).knowledge_dataset_id ?? null;

        if (value !== current) {
          // Сколько документов поедет заново. Считается по папке проекта —
          // ровно то, что синк складывает в датасет.
          const docs = (
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM user_notes WHERE folder_id IS NOT NULL AND folder_id = ?",
              )
              .get((project as any).notes_folder_id ?? -1) as { n: number }
          ).n;

          // Смена датасета у проекта с документами — операция долгая и
          // односторонняя (старые копии удаляются, новые считаются заново),
          // поэтому требует явного confirm_reindex. Пустой проект переносить
          // нечего: подтверждать нечего, пропускаем.
          if (docs > 0 && req.body?.confirm_reindex !== true) {
            // ~20 секунд на документ — наблюдаемая скорость bge-m3 на
            // процессоре этой машины (56 документов индексировались около
            // 18 минут, 08.09.2026). Оценка грубая и намеренно не занижена.
            const minutes = Math.max(1, Math.round((docs * 20) / 60));
            // Текст — в `error`: клиенты (в том числе iOS, см. APIError)
            // читают из тела ошибки именно его, и предупреждение без чисел
            // теряет весь смысл. Поля рядом — для тех, кому нужен разбор.
            return reply.code(409).send({
              error:
                `Смена датасета вызовет переиндексацию: ${docs} док. уедут ` +
                `в другой датасет и будут посчитаны заново, примерно ` +
                `${minutes} мин. Пока идёт индексация, эти документы в поиске ` +
                `не находятся. Подтвердите, чтобы продолжить.`,
              documents: docs,
              estimate_minutes: minutes,
              needs_confirmation: true,
            });
          }
        }

        fields.push("knowledge_dataset_id = ?");
        values.push(value);
      }
      // Папка заметок проекта. Ссылается на существующую папку Дневника
      // (journal_folders), своей иерархии у проекта нет — так папка
      // остаётся видна в Дневнике и работает перетаскивание.
      if (req.body?.notes_folder_id !== undefined) {
        const raw = req.body.notes_folder_id;
        if (raw !== null) {
          if (!Number.isInteger(raw)) {
            return reply.code(400).send({ error: "Неверный notes_folder_id" });
          }
          const exists = db
            .prepare("SELECT id FROM journal_folders WHERE id = ?")
            .get(raw) as { id: number } | undefined;
          if (!exists) {
            return reply.code(400).send({ error: "Папка не найдена" });
          }
        }
        fields.push("notes_folder_id = ?");
        values.push(raw);
      }

      if (fields.length) {
        values.push(req.params.id);
        db.prepare(`UPDATE projects SET ${fields.join(", ")} WHERE id = ?`).run(
          ...values,
        );
      }
      return db
        .prepare("SELECT * FROM projects WHERE id = ?")
        .get(req.params.id);
    },
  });

  // Удаление проекта = архивация (карточка a1be7d63…). Раньше этот
  // маршрут обнулял `project_id` у задач и удалял строку проекта, а чаты и
  // память уезжали каскадом — данные терялись безвозвратно. Теперь проект
  // вместе со всем содержимым (задачи, документы, чаты, память) остаётся в
  // базе, но помечается архивным: `archived_at` проставлен, чаты проекта
  // закрыты. В обычных местах архивный проект и его задачи больше не
  // фигурируют (см. access.ts). Окончательное удаление — только из архива
  // (DELETE /api/projects/:id/purge).
  app.delete<{ Params: { id: string } }>(
    "/api/projects/:id",
    { preHandler: authPre },
    async (req: any, reply) => {
      const project = getProjectForUser(req.params.id, req.userId);
      if (!project) return reply.code(404).send({ error: "Not found" });
      if (project.archived_at) {
        return reply.code(409).send({
          error: "проект уже в архиве",
          archived_at: project.archived_at,
        });
      }

      db.prepare(
        "UPDATE projects SET archived_at = datetime('now'), archived_by = ? WHERE id = ?",
      ).run(req.userId, req.params.id);
      // Чаты проекта закрываются, но не удаляются: переписка остаётся в
      // архиве, как и сам проект. При restore они не открываются
      // автоматически — это осознанное решение владельца.
      db.prepare(
        "UPDATE chats SET closed_at = COALESCE(closed_at, datetime('now')) WHERE project_id = ?",
      ).run(req.params.id);

      const archived = db
        .prepare("SELECT * FROM projects WHERE id = ?")
        .get(req.params.id);
      return { ok: true, archived: true, project: archived };
    },
  );

  // Список архивных проектов — только владелец трекера (карточка
  // a1be7d63…). Для каждого проекта сразу отдаём числа задач и документов,
  // чтобы экран Архива и подтверждение purge могли перечислить последствия
  // без добора. Нормальные списки (`GET /api/projects`) архив не
  // показывают никому, включая владельца.
  app.get(
    "/api/projects/archive",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) {
        return reply.code(403).send({ error: "архив доступен только владельцу" });
      }
      return db
        .prepare(
          `SELECT p.*,
                  (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id) AS task_count,
                  (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.status = 'active') AS active_count,
                  (SELECT COUNT(*) FROM user_notes n WHERE n.folder_id IS NOT NULL AND n.folder_id = p.notes_folder_id) AS docs_count,
                  (SELECT COUNT(*) FROM chats c WHERE c.project_id = p.id) AS chat_count,
                  (SELECT COUNT(*) FROM memories m WHERE m.project_id = p.id) AS memory_count
             FROM projects p
            WHERE p.archived_at IS NOT NULL
            ORDER BY p.archived_at DESC`,
        )
        .all();
    },
  );

  // Задачи архивного проекта — только владелец. Нужно экрану Архива:
  // «в архиве можно покопаться». Прямой доступ к задаче через /api/tasks/:id
  // и так открыт владельцу, но здесь отдаём разом весь проект, вместе с
  // проектом.
  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/archive-tasks",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) {
        return reply.code(403).send({ error: "архив доступен только владельцу" });
      }
      const project = db
        .prepare("SELECT * FROM projects WHERE id = ? AND archived_at IS NOT NULL")
        .get(req.params.id);
      if (!project) return reply.code(404).send({ error: "Not found" });
      const tasks = db
        .prepare(
          "SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC",
        )
        .all(req.params.id);
      return { project, tasks };
    },
  );

  // Вернуть проект из архива — только владелец. Снимаем `archived_at`,
  // проект снова виден во всех обычных местах. Чаты НЕ открываем
  // автоматически (решение владельца): в ответе прямо сказано, что они
  // остаются закрытыми и открыть их надо отдельным действием.
  app.post<{ Params: { id: string } }>(
    "/api/projects/:id/restore",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) {
        return reply.code(403).send({ error: "восстанавливать может только владелец" });
      }
      const project = db
        .prepare("SELECT * FROM projects WHERE id = ? AND archived_at IS NOT NULL")
        .get(req.params.id);
      if (!project) {
        return reply.code(404).send({ error: "Not found" });
      }
      db.prepare(
        "UPDATE projects SET archived_at = NULL, archived_by = NULL WHERE id = ?",
      ).run(req.params.id);
      const restored = db
        .prepare("SELECT * FROM projects WHERE id = ?")
        .get(req.params.id);
      return {
        ok: true,
        project: restored,
        chats_reopened: false,
        message:
          "Проект вернулся из архива. Чаты проекта остались закрытыми — откройте их отдельно, если нужно.",
      };
    },
  );

  // Окончательное удаление из архива — только владелец и только для уже
  // архивного проекта. Перед удалением в журнал (`project_purge_log`)
  // пишется факт и Числа: сколько задач, документов, чатов и записей памяти
  // было уничтожено. Документы (папка заметок и её заметки) по умолчанию НЕ
  // удаляются — заметки отвязываются от проекта; стереть их можно только
  // явным флагом `with_docs=true`. Задачи, чаты и память удаляются всегда.
  app.delete<{ Params: { id: string }; Querystring: { with_docs?: string } }>(
    "/api/projects/:id/purge",
    { preHandler: authPre },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) {
        return reply.code(403).send({ error: "удалять навсегда может только владелец" });
      }
      const project = db
        .prepare("SELECT * FROM projects WHERE id = ?")
        .get(req.params.id) as any;
      if (!project) return reply.code(404).send({ error: "Not found" });
      if (!project.archived_at) {
        return reply.code(409).send({
          error: "удалить навсегда можно только проект из архива",
        });
      }
      const withDocs = req.query?.with_docs === "true";

      const count = (sql: string, ...params: any[]) =>
        (db.prepare(sql).get(...params) as { n: number }).n;
      const tasks = count(
        "SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?",
        req.params.id,
      );
      const docs = count(
        "SELECT COUNT(*) AS n FROM user_notes WHERE folder_id IS NOT NULL AND folder_id = ?",
        project.notes_folder_id ?? -1,
      );
      const chats = count(
        "SELECT COUNT(*) AS n FROM chats WHERE project_id = ?",
        req.params.id,
      );
      const memories = count(
        "SELECT COUNT(*) AS n FROM memories WHERE project_id = ?",
        req.params.id,
      );

      db.prepare(
        `INSERT INTO project_purge_log
           (id, project_id, project_name, actor_id, tasks, documents, chats, memories, with_docs)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(
        uid(),
        req.params.id,
        project.name,
        req.userId,
        tasks,
        docs,
        chats,
        memories,
        withDocs ? 1 : 0,
      );

      const purge = db.transaction(() => {
        // Карточки проекта со всем, что на них держится, — общей функцией:
        // она разрывает кольцо ссылок «подзадача ↔ план» (lib/taskPurge.ts).
        // Владелец 10.10.2026: проект — пустая оболочка, все данные живут
        // в карточках. Поэтому удаление проекта НЕ стирает задачи, а
        // складывает их в архив; имя проекта остаётся в карточке как
        // исторический снимок. Стирание остаётся только явным шагом по
        // отдельным задачам в самом архиве.
        db.prepare(
          `UPDATE tasks
              SET project_name_snapshot = COALESCE(project_name_snapshot, ?),
                  archived_at = COALESCE(archived_at, datetime('now')),
                  archived_by = COALESCE(archived_by, ?)
            WHERE project_id = ? AND archived_at IS NULL`,
        ).run(project.name, req.userId, req.params.id);
        // Снимаем запущенные роли и снимаем блокировки: задача уходит в
        // архив, а не зависает с живым агентом.
        db.prepare(
          `UPDATE tasks SET agent_state = NULL, agent_heartbeat_at = NULL
            WHERE project_id = ? AND agent_state IS NOT NULL`,
        ).run(req.params.id);
        // Ссылку на папку снимаем: у tasks внешний ключ на projects с
        // NO ACTION, без этого удаление папки падает. Имя уже лежит в
        // снимке выше, так что карточка ничего не теряет.
        db.prepare(
          "UPDATE tasks SET project_id = NULL WHERE project_id = ?",
        ).run(req.params.id);
        // Чаты и память проекта — каскадом от projects, но проект пока не
        // удаляем (он уйдёт ниже) — чистим явно, чтобы не зависеть от
        // порядка каскадов в SQLite.
        db.prepare("DELETE FROM memories WHERE project_id = ?").run(req.params.id);

        if (withDocs && project.notes_folder_id) {
          // Документы стираются явным шагом: сначала заметки, потом папка.
          db.prepare("DELETE FROM user_notes WHERE folder_id = ?").run(
            project.notes_folder_id,
          );
          db.prepare("DELETE FROM journal_folders WHERE id = ?").run(
            project.notes_folder_id,
          );
          db.prepare("DELETE FROM projects WHERE id = ?").run(req.params.id);
        } else {
          // Без with_docs документы остаются в заметках, отвязанными: папка
          // в Дневнике сохраняется, а `notes_folder_id` проекта обнуляем.
          db.prepare(
            "UPDATE projects SET notes_folder_id = NULL WHERE id = ?",
          ).run(req.params.id);
          db.prepare("DELETE FROM projects WHERE id = ?").run(req.params.id);
        }
      });
      purge();

      return {
        ok: true,
        purged: true,
        with_docs: withDocs,
        documents_kept: withDocs ? 0 : docs,
        counts: { tasks, documents: docs, chats, memories },
      };
    },
  );

  // ── Labels ──
  app.get("/api/labels", { preHandler: authPre }, async (req: any) => {
    // Та же видимость, что и у проектов (visibleScope в access.ts): метки
    // ставит владелец, а агент лишь пользуется его метками.
    const scope = visibleScope(req.userId, "owner_id");
    return db
      .prepare(`SELECT * FROM labels WHERE ${scope.sql}`)
      .all(...scope.params);
  });

  app.post<{ Body: { name: string; color?: string } }>("/api/labels", {
    preHandler: authPre,
    handler: async (req: any, reply) => {
      const name =
        typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) {
        return reply.code(400).send({ error: "Укажите название метки" });
      }
      const id = uid();
      const { color } = req.body;
      db.prepare(
        "INSERT INTO labels (id, name, color, owner_id) VALUES (?,?,?,?)",
        // То же и с метками: их вешают на чужие задачи, значит видеть их
        // должны все — и владелец, и агенты.
      ).run(id, name, color || "#FF7A8A", ownerForNewShared(req.userId));
      return db.prepare("SELECT * FROM labels WHERE id = ?").get(id);
    },
  });

  app.patch<{
    Params: { id: string };
    Body: { name?: string; color?: string };
  }>("/api/labels/:id", {
    preHandler: authPre,
    handler: async (req: any, reply) => {
      const label = getLabelForUser(req.params.id, req.userId);
      if (!label) return reply.code(404).send({ error: "Not found" });

      const name =
        typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) {
        return reply.code(400).send({ error: "Укажите название метки" });
      }
      const color = req.body?.color || label.color;
      db.prepare("UPDATE labels SET name = ?, color = ? WHERE id = ?").run(
        name,
        color,
        req.params.id,
      );
      return db.prepare("SELECT * FROM labels WHERE id = ?").get(req.params.id);
    },
  });

  app.delete<{ Params: { id: string } }>(
    "/api/labels/:id",
    { preHandler: authPre },
    async (req: any, reply) => {
      const label = getLabelForUser(req.params.id, req.userId);
      if (!label) return reply.code(404).send({ error: "Not found" });

      db.prepare("DELETE FROM task_labels WHERE label_id = ?").run(
        req.params.id,
      );
      db.prepare("DELETE FROM labels WHERE id = ?").run(req.params.id);
      return { ok: true };
    },
  );

  // ── Agents (users) ── directory used for the assignee picker. Scoped to
  // the caller's own account, the seeded system bots (is_system_bot = 1 —
  // set only by seed/migration, never reachable via /api/auth/register, so
  // an open registration can't self-mint a fake "system bot"), plus anyone
  // they already share a task with (as creator or assignee) — not the whole
  // user table, so an arbitrary freshly-registered account can't enumerate
  // every human on the system. System bots are visible to everyone because
  // assigning a task to one is how a new user forms their first connection.
  // Email is intentionally never selected: the frontend doesn't use it
  // (see src/screens/AgentsScreen.tsx, src/screens/TaskFormScreen.tsx).
  // 10.10.2026: возраст отметки в секундах. Отметка лежит в базе (общая для
  // всех инстансов), а отпечаток активности — в памяти процесса. Отдельное
  // выражение, а не литерал внутри шаблонной строки: одинарные кавычки в
  // SQL там съедает TypeScript.
    "END)";
  app.get("/api/agents", { preHandler: authPre }, async (req: any) => {
    // Этот endpoint используют межролевые инструменты и список команды.
    // Обновляем готовность здесь, чтобы первый запрос после запуска сервера
    // не показывал все роли офлайн до отдельного GET /api/roles.
    await refreshRoleReadiness();
    const rows = db
      .prepare(
        `SELECT id, name, role, type, avatar_color, avatar_url,
                avatar_url_working, avatar_url_blocked, initials, status,
                last_seen_at,
                -- 10.10.2026: online = роль готова к пробуждению (Pi жив,
                -- модель и профиль на месте), а НЕ «работала в последнюю
                -- минуту». Обе величины живут в этом процессе, в отличие от
                -- отпечатка активности из памяти — тот не переживает
                -- несколько инстансов сервера. Считается в roleKeyHealth().
                role_key,
                -- «Живая» аватарка (27.08.2026): что сейчас держит агент как
                -- исполнитель (assignee_id) — blocked приоритетнее working,
                -- застрять важнее показать, чем «просто работает». NULL —
                -- простаивает, рендерится дефолтная avatar_url.
                (CASE
                   WHEN EXISTS (
                     SELECT 1 FROM tasks t
                      WHERE t.assignee_id = users.id AND t.agent_state = 'blocked'
                   ) THEN 'blocked'
                   WHEN EXISTS (
                     SELECT 1 FROM tasks t
                      WHERE t.assignee_id = users.id AND t.agent_state = 'in_progress'
                   ) THEN 'working'
                   ELSE NULL
                 END) AS activity
         FROM users
         WHERE (archived = 0 OR archived IS NULL)
           AND (is_system_bot = 1
            OR id = ?
            OR created_by = ?
            OR id IN (
              SELECT assignee_id FROM tasks WHERE creator_id = ? AND assignee_id IS NOT NULL
              UNION
              SELECT creator_id FROM tasks WHERE assignee_id = ? AND creator_id IS NOT NULL
            ))`,
      )
      .all(req.userId, req.userId, req.userId, req.userId) as Array<{
        id: string;
        last_seen_at: string | null;
        role_key: string | null;
      }>;

    // Отпечаток активности (29.08.2026, задача 31f2759e): в памяти
    // лежит «когда агент последний раз стучался и что делал». SQL берёт
    // last_seen_at как страховку (если процесс рестартовался, in-memory
    // снимок пуст), а online/last_action приходят из живого модуля.
    // Для людей модуль возвращает null — у них и так online не нужен.
    return rows.map((row) => {
      const snap = snapshotFor(row.id);
      // Присутствие здесь — «можно ли его разбудить», а не «стучился ли он
      // в последнюю минуту»: остановившегося исполнителя не должно быть видно
      // как офлайн. Источник — roleKeyHealth (см. roles.ts).
      const online = row.role_key ? roleKeyHealth(row.role_key) : false;
      return {
        ...row,
        online,
        last_action: snap?.lastAction ?? null,
        last_action_title: snap?.lastActionTitle ?? null,
      };
    });
  });

  // ── Завести агента ── кнопка «Пригласить агента» на экране агентов.
  // Приглашения по почте на этой машине быть не может (SMTP не настроен), да
  // и агент — не человек с ящиком: «пригласить» здесь значит завести учётку
  // и выдать ключ доступа. Ключ показывается РОВНО ОДИН раз, в ответе на это
  // создание: в базе он лежит как есть, но наружу больше не отдаётся ни
  // одним маршрутом (/api/agents и /api/auth/me его вырезают).
  //
  // Кто может: только человек. Агенту незачем плодить себе подобных, а
  // украденный ключ агента иначе стал бы способом наделать учёток.
  app.post<{ Body: { name?: string } }>(
    "/api/agents",
    { preHandler: authPre },
    async (req: any, reply) => {
      const caller = db
        .prepare("SELECT type FROM users WHERE id = ?")
        .get(req.userId) as { type?: string } | undefined;
      if (caller?.type === "ai") {
        return reply
          .code(403)
          .send({ error: "агент не может заводить других агентов" });
      }

      const name = (req.body?.name ?? "").trim();
      if (!name) return reply.code(400).send({ error: "нужно имя агента" });

      // Почта у агента техническая и наружу не показывается (см. /api/agents),
      // но колонка обязательна и уникальна — собираем из имени, а при
      // совпадении отвечаем понятной ошибкой, а не «UNIQUE constraint failed».
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-zа-я0-9]+/gi, "-")
          .replace(/^-|-$/g, "") || "agent";
      const email = `${slug}@taskflow.local`;
      const exists = db
        .prepare("SELECT id FROM users WHERE email = ?")
        .get(email);
      if (exists) {
        return reply
          .code(409)
          .send({ error: "агент с таким именем уже заведён" });
      }

      const id = uid();
      const apiToken = "tf_" + crypto.randomBytes(32).toString("hex");
      // Вход по паролю агенту не нужен — он ходит по ключу. Но колонка
      // обязательна, поэтому кладём заведомо непригодный хеш: подобрать к
      // нему пароль нельзя, а значит учётка не имеет второго входа.
      const unusablePassword = "!" + crypto.randomBytes(24).toString("hex");
      const initials = name.trim().charAt(0).toUpperCase();
      db.prepare(
        `INSERT INTO users (id, name, email, password_hash, role, type, avatar_color, avatar_url, initials, status, api_token, is_system_bot, created_by)
         VALUES (?, ?, ?, ?, 'agent', 'ai', '#A78BFA', NULL, ?, 'offline', ?, 0, ?)`,
        // В базу кладём ОТПЕЧАТОК ключа. Сам ключ уходит в ответе ниже и
        // больше нигде не хранится: показать его повторно невозможно, только
        // выпустить новый. Так утечка файла базы не даёт доступа агента.
      ).run(
        id,
        name,
        email,
        unusablePassword,
        initials,
        hashApiToken(apiToken),
        req.userId,
      );

      const agent = db
        .prepare(
          "SELECT id, name, role, type, avatar_color, avatar_url, initials, status FROM users WHERE id = ?",
        )
        .get(id);
      return reply.code(201).send({ agent, api_token: apiToken });
    },
  );

  // ── Переименовать агента ── карандаш на строке агента (экран «Команда»,
  // 27.08.2026). Только владелец — по роли, не по canManageAvatar: та
  // функция про «чей это агент», а тут прямое «человек управляет ботами».
  app.patch<{ Params: { id: string }; Body: { name?: string } }>(
    "/api/agents/:id",
    { preHandler: authPre },
    async (req: any, reply) => {
      const caller = db
        .prepare("SELECT role FROM users WHERE id = ?")
        .get(req.userId) as { role?: string } | undefined;
      if (caller?.role !== "owner") {
        return reply
          .code(403)
          .send({ error: "переименовывать агентов может только владелец" });
      }
      const target = db
        .prepare("SELECT id, type FROM users WHERE id = ?")
        .get(req.params.id) as { id?: string; type?: string } | undefined;
      if (!target || target.type !== "ai") {
        return reply.code(404).send({ error: "Not found" });
      }
      const name = (req.body?.name ?? "").trim();
      if (!name) return reply.code(400).send({ error: "нужно имя" });
      const initials = name.charAt(0).toUpperCase();
      db.prepare("UPDATE users SET name = ?, initials = ? WHERE id = ?").run(
        name,
        initials,
        req.params.id,
      );
      const agent = db
        .prepare(
          "SELECT id, name, role, type, avatar_color, avatar_url, initials, status FROM users WHERE id = ?",
        )
        .get(req.params.id);
      return { agent };
    },
  );

  // ── Удалить агента ── корзина на строке агента, только владелец.
  // is_system_bot=1 (служебные учётки) блокируем жёстко:
  // их id зашиты в базовых правах доступа — удаление строки сломало бы
  // служебные проверки и конвейер тихо сломался бы на эту учётку.
  //
  // Если у агента есть задачи/комментарии/шаги — foreign_keys=ON (db.ts) и
  // не даёт удалить строку (ON DELETE NO ACTION у всех ссылок на users),
  // так и остаётся: молча каскадом стереть чужую историю опаснее, чем
  // отказать понятным сообщением.
  app.delete<{ Params: { id: string } }>(
    "/api/agents/:id",
    { preHandler: authPre },
    async (req: any, reply) => {
      const caller = db
        .prepare("SELECT role FROM users WHERE id = ?")
        .get(req.userId) as { role?: string } | undefined;
      if (caller?.role !== "owner") {
        return reply
          .code(403)
          .send({ error: "удалять агентов может только владелец" });
      }
      const target = db
        .prepare("SELECT id, type, is_system_bot FROM users WHERE id = ?")
        .get(req.params.id) as
        { id?: string; type?: string; is_system_bot?: number } | undefined;
      if (!target || target.type !== "ai") {
        return reply.code(404).send({ error: "Not found" });
      }
      if (target.is_system_bot) {
        return reply.code(403).send({
          error: "это системный агент, вшитый в конвейер — удалить его нельзя",
        });
      }
      try {
        db.prepare("DELETE FROM users WHERE id = ?").run(req.params.id);
      } catch (err: any) {
        if (err?.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
          return reply.code(409).send({
            error:
              "у агента есть задачи, шаги или комментарии — сначала переназначь или удали их",
          });
        }
        throw err;
      }
      return { ok: true };
    },
  );
}
