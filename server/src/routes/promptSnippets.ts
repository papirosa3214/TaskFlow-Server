/**
 * Заготовки промптов владельца («База знаний» в композере, владелец 04.12.2026).
 *
 * Владелец держит короткие шаблоны ожидаемого действия роли и подкрепляет ими
 * свой запрос: «проверь и докажи источниками», «только диагностика, без
 * правок». Хранятся в базе — видны и с телефона, и с сервера; создаются как
 * руками, так и импортом из файла (JSON-массив или простой текст с разделителем).
 *
 *   GET    /api/prompt-snippets            — список владельца
 *   POST   /api/prompt-snippets            — создать {title, when_to_use, body}
 *   PATCH  /api/prompt-snippets/:id        — правка
 *   DELETE /api/prompt-snippets/:id        — удалить
 *   POST   /api/prompt-snippets/import     — импорт из файла {text} или {items:[…]}
 */
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import db from "../db.js";
import { authOrApiToken } from "../auth.js";

type SnippetRow = {
  id: string;
  title: string;
  when_to_use: string;
  body: string;
  sort_order: number;
  source: string;
  updated_at: string;
};

const TITLE_MAX = 60;
const WHEN_MAX = 120;
const BODY_MAX = 4000;
/** Сколько заготовок владельцу хватает с запасом; лишнее — сигнал «почисти». */
const SNIPPETS_MAX = 200;

/** Готовые заготовки, которые кладутся владельцу при первом открытии. */
const STARTERS: Array<{ title: string; when: string; body: string }> = [
  {
    title: "Проверь и докажи",
    when: "нужен ответ с источниками и проверкой",
    body: "Проверь каждый факт и поставь рядом источник: файл:строка, документ note://, URL. Чего не проверил — скажи прямо, не выдавай за факт.",
  },
  {
    title: "Только диагностика",
    when: "сначала разбор, без правок кода",
    body: "Только диагностика: найди причину и назови её с доказательством. Ничего не меняй и не коммить, пока я не скажу.",
  },
  {
    title: "План, потом работа",
    when: "большая задача, хочу увидеть план",
    body: "Сначала составь план с критериями приёмки и покажи его мне. Код правь только после моего подтверждения.",
  },
  {
    title: "Сдай отчётом",
    when: "нужен итог с проверками и ограничениями",
    body: "В конце сдай итог: что сделано, где лежит (коммит/путь), как проверить, что не сделано и почему.",
  },
  {
    title: "Сравни с чистым HEAD",
    when: "надо отделить старые ошибки от новых",
    body: "Сверь работу с чистым HEAD: отдели то, что было красным раньше, от того, что сломалось сейчас. Покажи доказательства по каждому.",
  },
  {
    title: "Сократи вызовы",
    when: "работа идёт одиночными командами",
    body: "Не ходи одиночными вызовами: найди все нужные места одним скриптом, правь за один запуск, проверяй одним прогоном. Скажи, сколько вызовов сэкономил.",
  },
  {
    title: "Переведи в навык",
    when: "повторяющаяся работа",
    body: "Оформи эту работу навыком: имя, когда применять, пошаговый сценарий, проверка. Проверь, что описание сработает по словам владельца.",
  },
];

function normalize(row: any): SnippetRow | null {
  if (!row) return null;
  return {
    id: String(row.id),
    title: String(row.title ?? ""),
    when_to_use: String(row.when_to_use ?? ""),
    body: String(row.body ?? ""),
    sort_order: Number(row.sort_order ?? 100),
    source: String(row.source ?? "owner"),
    updated_at: String(row.updated_at ?? ""),
  };
}

function cleanField(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n/g, "\n").trim().slice(0, max);
}

/** Разбор импортируемого файла: JSON-массив или «Заголовок :: когда» + текст. */
export function parseSnippetsFile(text: string): Array<{ title: string; when?: string; body: string }> {
  const raw = text.trim();
  if (!raw) return [];
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : Array.isArray((parsed as any)?.items) ? (parsed as any).items : [parsed];
      return items
        .map((item: any) => ({
          title: cleanField(item?.title ?? item?.name, TITLE_MAX),
          when: cleanField(item?.when_to_use ?? item?.when ?? item?.usage, WHEN_MAX),
          body: cleanField(item?.body ?? item?.text ?? item?.prompt, BODY_MAX),
        }))
        .filter((item: any) => item.title && item.body);
    } catch {
      // Не JSON — ниже попробуем текстовый формат.
    }
  }
  // Текстовый формат: блоки через пустую строку или «---»;
  // первая строка блока — заголовок (можно «Заголовок :: когда»).
  return raw
    .split(/^\s*-{3,}\s*$/m)
    .flatMap((chunk) => chunk.split(/\n\s*\n(?=[^\n]+\n)/))
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [head, ...rest] = chunk.split("\n");
      const [title, when] = head.split("::");
      return {
        title: cleanField(title, TITLE_MAX),
        when: cleanField(when, WHEN_MAX),
        body: cleanField(rest.join("\n"), BODY_MAX),
      };
    })
    .filter((item) => item.title && item.body);
}

export async function registerPromptSnippetRoutes(app: FastifyInstance): Promise<void> {
  const list = (ownerId: string) =>
    (db
      .prepare("SELECT id, title, when_to_use, body, sort_order, source, updated_at FROM prompt_snippets WHERE owner_id = ? ORDER BY sort_order, title")
      .all(ownerId) as any[])
      .map(normalize)
      .filter(Boolean);

  const isOwner = (userId: string) => {
    const row = db.prepare("SELECT role FROM users WHERE id = ?").get(userId) as { role?: string } | undefined;
    return row?.role === "owner";
  };

  app.get("/api/prompt-snippets", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
    let items = list(req.userId);
    // Первый заход: кладём готовые заготовки, чтобы было из чего выбирать.
    if (items.length === 0) {
      const seeded = db.prepare("SELECT 1 FROM prompt_snippets WHERE owner_id = ? LIMIT 1").get(req.userId);
      if (!seeded) {
        const insert = db.prepare(
          "INSERT INTO prompt_snippets (id, owner_id, title, when_to_use, body, sort_order, source) VALUES (?,?,?,?,?,?,'starter')",
        );
        const tx = db.transaction(() => {
          STARTERS.forEach((item, index) => insert.run(randomUUID(), req.userId, item.title, item.when, item.body, (index + 1) * 10));
        });
        tx();
        items = list(req.userId);
      }
    }
    return { items, max: SNIPPETS_MAX };
  });

  app.post("/api/prompt-snippets", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
    const title = cleanField(req.body?.title, TITLE_MAX);
    const body = cleanField(req.body?.body, BODY_MAX);
    if (!title || !body) return reply.code(400).send({ error: "нужны название и текст" });
    const count = (db.prepare("SELECT count(*) AS n FROM prompt_snippets WHERE owner_id = ?").get(req.userId) as { n: number }).n;
    if (count >= SNIPPETS_MAX) return reply.code(409).send({ error: `заготовок уже ${SNIPPETS_MAX}, удалите лишние` });
    const id = randomUUID();
    db.prepare(
      "INSERT INTO prompt_snippets (id, owner_id, title, when_to_use, body, sort_order) VALUES (?,?,?,?,?,?)",
    ).run(id, req.userId, title, cleanField(req.body?.when_to_use, WHEN_MAX), body, Number(req.body?.sort_order) || (count + 1) * 10);
    return { item: normalize(db.prepare("SELECT * FROM prompt_snippets WHERE id = ?").get(id)) };
  });

  app.patch("/api/prompt-snippets/:id", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
    const row = db.prepare("SELECT * FROM prompt_snippets WHERE id = ? AND owner_id = ?").get(req.params.id, req.userId) as SnippetRow | undefined;
    if (!row) return reply.code(404).send({ error: "заготовка не найдена" });
    const title = req.body?.title === undefined ? row.title : cleanField(req.body.title, TITLE_MAX);
    const body = req.body?.body === undefined ? row.body : cleanField(req.body.body, BODY_MAX);
    if (!title || !body) return reply.code(400).send({ error: "название и текст не могут быть пустыми" });
    db.prepare(
      "UPDATE prompt_snippets SET title=?, when_to_use=?, body=?, sort_order=?, updated_at=datetime('now') WHERE id=? AND owner_id=?",
    ).run(
      title,
      req.body?.when_to_use === undefined ? row.when_to_use : cleanField(req.body.when_to_use, WHEN_MAX),
      body,
      req.body?.sort_order === undefined ? row.sort_order : Number(req.body.sort_order) || row.sort_order,
      row.id,
      req.userId,
    );
    return { item: normalize(db.prepare("SELECT * FROM prompt_snippets WHERE id = ?").get(row.id)) };
  });

  app.delete("/api/prompt-snippets/:id", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
    const info = db.prepare("DELETE FROM prompt_snippets WHERE id = ? AND owner_id = ?").run(req.params.id, req.userId);
    if (info.changes === 0) return reply.code(404).send({ error: "заготовка не найдена" });
    return { ok: true };
  });

  app.post("/api/prompt-snippets/import", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "только владелец" });
    const parsed = Array.isArray(req.body?.items)
      ? (req.body.items as any[])
          .map((item) => ({
            title: cleanField(item?.title, TITLE_MAX),
            when: cleanField(item?.when_to_use ?? item?.when, WHEN_MAX),
            body: cleanField(item?.body, BODY_MAX),
          }))
          .filter((item) => item.title && item.body)
      : parseSnippetsFile(String(req.body?.text ?? ""));
    if (!parsed.length) return reply.code(400).send({ error: "в файле не нашлось заготовок: нужны название и текст" });
    const count = (db.prepare("SELECT count(*) AS n FROM prompt_snippets WHERE owner_id = ?").get(req.userId) as { n: number }).n;
    const room = Math.max(0, SNIPPETS_MAX - count);
    const taken = parsed.slice(0, room);
    const insert = db.prepare(
      "INSERT INTO prompt_snippets (id, owner_id, title, when_to_use, body, sort_order, source) VALUES (?,?,?,?,?,?,'file')",
    );
    const tx = db.transaction(() => {
      taken.forEach((item, index) => insert.run(randomUUID(), req.userId, item.title, item.when ?? "", item.body, (count + index + 1) * 10));
    });
    tx();
    return { ok: true, imported: taken.length, skipped: parsed.length - taken.length };
  });
}
