// Каталог моделей TaskFlow: чтение из БД и синк с первоисточником.
//
// Владелец 02.12.2026: список моделей должен нести цену, контекст и дату
// знаний, и брать их с первоисточника (models.dev), а не поднимать внешнего
// агента ради каждого показа пикера. GET отдаёт то, что уже в базе и не ждёт
// сети: устарело — синк уходит в фон.
import type {FastifyInstance} from "fastify";
import {authOrApiToken} from "../auth.js";
import {
  catalogIsStale,
  countCatalogRows,
  lastSync,
  listModelCatalog,
  syncModelCatalog,
} from "../runtime/modelCatalogSync.js";

export function registerModelCatalogRoutes(app: FastifyInstance): void {
  app.get("/api/models/catalog", {preHandler: authOrApiToken}, async (req: any) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    if (catalogIsStale()) {
      // Не блокируем ответ: пикер получает то, что есть, а свежее подтянется.
      void syncModelCatalog().catch(() => {});
    }
    return {
      sync: lastSync(),
      всего: countCatalogRows(),
      models: listModelCatalog({
        provider: typeof query.provider === "string" ? query.provider : undefined,
        query: typeof query.q === "string" ? query.q : undefined,
        limit: typeof query.limit === "string" ? Number(query.limit) : undefined,
      }),
    };
  });

  // Ручное обновление — кнопка «Обновить каталог». Ждёт синк: владелец должен
  // видеть исход, а не «поставили в очередь».
  app.post("/api/models/catalog/sync", {preHandler: authOrApiToken}, async () => {
    const result = await syncModelCatalog({force: true});
    return {...result, всего: countCatalogRows()};
  });
}
