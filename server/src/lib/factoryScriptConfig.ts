// Флаг движка скриптов фабрики (этап 1).
//
// FACTORY_SCRIPT_ENGINE=off|on (по умолчанию off). Дополнительно можно
// обкатывать по списку slug-ов: FACTORY_SCRIPT_ENGINE_SLUGS=release_triage,…
// при непустом списке script-шаблоны разрешены только этим slug-ам.
// Флаг читается на каждый вызов, поэтому тесты могут включать его точечно.

export function factoryScriptEngineEnabled(slug?: string | null): boolean {
  const mode = (process.env.FACTORY_SCRIPT_ENGINE ?? "off").trim().toLowerCase();
  if (mode !== "on") return false;
  const allow = (process.env.FACTORY_SCRIPT_ENGINE_SLUGS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!allow.length) return true;
  return !!slug && allow.includes(slug);
}
