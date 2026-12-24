// Маршрутизация ролей: рабочая настройка — в БД, а не в файле репозитория.
//
// Владелец 02.12.2026: смена модели в настройках писала
// scripts/role-routing.yaml внутри репозитория, поэтому настройка выглядела
// как правка кода — постоянный грязный git status и риск потерять выбор при
// checkout/деплое. Теперь источник — таблица role_routing (миграция 243),
// YAML остаётся семечком и экспортом.
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { loadRuntimeConfig, writeRuntimeConfig } from "../src/roleRouting.js";

const LIVE_YAML = path.resolve(__dirname, "../scripts/role-routing.yaml");
const savedOverride = process.env.TASKFLOW_ROLE_ROUTING_FILE;

beforeAll(() => {
  migrate();
  runMigrations();
  // Тест проверяет боевой режим: подмены файла нет, значит читаем БД.
  delete process.env.TASKFLOW_ROLE_ROUTING_FILE;
});

afterAll(() => {
  if (savedOverride === undefined) delete process.env.TASKFLOW_ROLE_ROUTING_FILE;
  else process.env.TASKFLOW_ROLE_ROUTING_FILE = savedOverride;
});

describe("role_routing в БД", () => {
  it("первое чтение сеет таблицу из YAML", () => {
    const config = loadRuntimeConfig();
    const rows = db.prepare("SELECT COUNT(*) AS c FROM role_routing").get() as { c: number };
    expect(rows.c).toBeGreaterThan(0);
    // Состав совпадает с тем, что дал файл: правка семечка не теряется.
    const role = Object.keys(config.models)[0];
    const row = db
      .prepare("SELECT primary_model FROM role_routing WHERE role_key = ?")
      .get(role) as { primary_model: string };
    expect(row.primary_model).toBe(config.models[role]);
  });

  it("смена модели пишется в БД, а файл репозитория не трогается", () => {
    const yamlBefore = fs.readFileSync(LIVE_YAML, "utf8");
    const config = loadRuntimeConfig();
    const target = "modelgo/routing-db-test";
    config.models.qa = target;
    config.fallbacks.qa = ["modelgo/routing-db-fallback"];
    writeRuntimeConfig(config);

    const reread = loadRuntimeConfig();
    expect(reread.models.qa).toBe(target);
    expect(reread.fallbacks.qa).toEqual(["modelgo/routing-db-fallback"]);
    // Главное: настройка не размазалась по исходникам.
    expect(fs.readFileSync(LIVE_YAML, "utf8")).toBe(yamlBefore);
  });

  it("явно переданный путь по-прежнему означает файл, а не БД", () => {
    const tmp = path.join(path.dirname(LIVE_YAML), "role-routing.test-copy.yaml");
    fs.copyFileSync(LIVE_YAML, tmp);
    try {
      const fromFile = loadRuntimeConfig(tmp);
      expect(fromFile.models.qa).not.toBe("modelgo/routing-db-test");
    } finally {
      fs.unlinkSync(tmp);
    }
  });
});
