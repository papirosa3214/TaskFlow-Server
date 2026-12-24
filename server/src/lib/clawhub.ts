/**
 * Каталог навыков ClawHub и установка в папку роли — серверная часть.
 *
 * Владелец 15.11.2026: «делаем серверные эндпоинты и экран в iOS» —
 * каталог public-read, токен нужен только на публикацию. Слаги там не
 * уникальны (`self-improving-agent` есть у двух владельцев), поэтому
 * ссылка на навык всегда `owner/slug`, а скачивание без owner даёт 409.
 *
 * Ни здесь, ни в роуте нет предметной логики на телефоне: клиент
 * спрашивает каталог и просит установить, всё разбирается и пишется тут.
 */

export type ClawhubSkillItem = {
  ref: string;
  slug: string;
  owner: string;
  name: string;
  summary: string;
  downloads: number;
  stars: number;
  url: string;
};

const CLAWHUB_BASE = "https://clawhub.ai/api/v1";
const CACHE_TTL_MS = 10 * 60 * 1000;

export class ClawhubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** `owner/slug` → части. Никаких `..` и слэшей внутри слага. */
export function parseSkillRef(ref: unknown): { owner: string; slug: string } {
  const text = typeof ref === "string" ? ref.trim().replace(/^@/, "") : "";
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([a-z0-9][a-z0-9._-]{0,63})$/.exec(text);
  if (!m) throw new ClawhubError("нужен вид owner/slug, например pskoett/self-improving-agent", 422);
  return { owner: m[1], slug: m[2] };
}

/**
 * Имя папки навыка в `roles/<роль>/skills/`. Слаг приходит снаружи, поэтому
 * всё, кроме `[a-z0-9-]`, выкидываем: имя становится структурой пути.
 */
export function skillFolderName(slug: string, requested?: string): string {
  const raw = (requested ?? slug).toLowerCase();

  const name = raw
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!name) throw new ClawhubError("пустое имя навыка", 422);
  return name.slice(0, 64);
}

/** Корень навыка внутри распакованного архива: `SKILL.md` в корне или в одной вложенной папке. */
export function skillRoot(files: string[]): string | null {
  const normalized = files.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, ""));
  const top = normalized.filter((f) => f === "SKILL.md");
  if (top.length) return "";
  const nested = normalized
    .filter((f) => f.endsWith("/SKILL.md"))
    .map((f) => f.slice(0, -"SKILL.md".length - 1))
    .filter((dir) => !dir.includes("/"));
  return nested.length === 1 ? nested[0] : null;
}

/** Один элемент `/search` или `/skills` — в плоский элемент каталога. */
export function toCatalogItem(raw: any, source: "search" | "list"): ClawhubSkillItem | null {
  if (!raw || typeof raw.slug !== "string") return null;
  const native = raw.native ?? {};
  const owner =
    (source === "search" ? native.ownerHandle : raw.ownerHandle) ??
    native.owner?.handle ??
    raw.owner ??
    "";
  const slug = raw.slug;
  if (!owner) return null;
  const stats = raw.stats ?? {};
  const summary =
    (source === "search" ? native.skill?.summary : raw.summary) ?? raw.summary ?? "";
  const display = raw.displayName ?? native.skill?.name ?? slug;
  return {
    ref: `${owner}/${slug}`,
    slug,
    owner,
    name: String(display).slice(0, 120),
    summary: String(summary).slice(0, 400),
    downloads: Number(source === "search" ? (raw.downloads ?? stats.downloads ?? 0) : (stats.downloads ?? 0)) || 0,
    stars: Number(stats.stars ?? 0) || 0,
    url: `https://clawhub.ai/${owner}/skills/${slug}`,
  };
}

/** Минимальный разбор ZIP: центральный каталог, только имена файлов. */
export function zipEntryNames(zip: Uint8Array): string[] {
  const names: string[] = [];
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // Ищем сигнатуру End of Central Directory (0x06054b50) с конца.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 66_000); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ClawhubError("архив навыка повреждён", 502);
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    names.push(decoder.decode(zip.subarray(offset + 46, offset + 46 + nameLen)));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const cache = new Map<string, { at: number; value: unknown }>();

export function cached<T>(key: string, now = Date.now()): T | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (now - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return hit.value as T;
}

export function cacheStore(key: string, value: unknown, now = Date.now()): void {
  cache.set(key, { at: now, value });
}

export function clearClawhubCache(): void {
  cache.clear();
}

async function clawhubFetch(url: string, timeoutMs = 20_000): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "user-agent": "taskflow-server/1.0", accept: "application/json, application/zip" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ClawhubError(`ClawHub недоступен: ${(error as Error).message}`, 502);
  }
  if (response.status === 429) {
    throw new ClawhubError("ClawHub ограничил частоту запросов, повторите через минуту", 429);
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => "")).slice(0, 200);
    throw new ClawhubError(`ClawHub ответил ${response.status}: ${text}`, response.status === 404 ? 404 : 502);
  }
  return response;
}

/** Поиск по каталогу. Ответ кэшируется на 10 минут — лимит считается по IP сервера. */
export async function searchClawhub(query: string, limit = 20): Promise<ClawhubSkillItem[]> {
  const key = `search:${query}:${limit}`;
  const hit = cached<ClawhubSkillItem[]>(key);
  if (hit) return hit;
  const url = `${CLAWHUB_BASE}/search?${new URLSearchParams({ q: query, limit: String(limit) })}`;
  const data = (await (await clawhubFetch(url)).json()) as any;
  const items = (Array.isArray(data?.results) ? data.results : [])
    .map((raw: any) => toCatalogItem(raw, "search"))
    .filter((item: ClawhubSkillItem | null): item is ClawhubSkillItem => !!item);
  cacheStore(key, items);
  return items;
}

/** Витрина каталога по популярности. Кэш тот же. */
export async function listClawhub(sort: "downloads" | "trending" | "recommended", limit = 20): Promise<ClawhubSkillItem[]> {
  const key = `list:${sort}:${limit}`;
  const hit = cached<ClawhubSkillItem[]>(key);
  if (hit) return hit;
  const url = `${CLAWHUB_BASE}/skills?${new URLSearchParams({ limit: String(limit), sort })}`;
  const data = (await (await clawhubFetch(url)).json()) as any;
  const items = (Array.isArray(data?.items) ? data.items : [])
    .map((raw: any) => toCatalogItem(raw, "list"))
    .filter((item: ClawhubSkillItem | null): item is ClawhubSkillItem => !!item);
  cacheStore(key, items);
  return items;
}

/** Карточка навыка: описание, ссылка, `SKILL.md` как есть (без установки). */
export async function showClawhub(ref: string): Promise<{
  item: ClawhubSkillItem | null;
  skillMd: string;
  canonicalUrl: string;
}> {
  const { owner, slug } = parseSkillRef(ref);
  const response = await clawhubFetch(
    `${CLAWHUB_BASE}/skills/${encodeURIComponent(slug)}?${new URLSearchParams({ ownerHandle: owner })}`,
  );
  const data = (await response.json()) as any;
  // Текст навыка лежит не в карточке, а отдельным файлом: /skills/{slug}/file?path=SKILL.md
  let skillMd = "";
  try {
    const fileUrl = `${CLAWHUB_BASE}/skills/${encodeURIComponent(slug)}/file?${new URLSearchParams({
      path: "SKILL.md",
      ownerHandle: owner,
    })}`;
    skillMd = (await (await clawhubFetch(fileUrl)).text()).slice(0, 60_000);
  } catch {
    // Файл не отдаётся (GitHub-backed навык) — карточка всё равно полезна.
  }
  return {
    item: toCatalogItem({ ...data, ownerHandle: data?.ownerHandle ?? owner, slug: data?.slug ?? slug }, "list"),
    skillMd,
    canonicalUrl: `https://clawhub.ai/${owner}/skills/${slug}`,
  };
}

/** Скачать ZIP навыка. `ownerHandle` обязателен: слаг не уникален. */
export async function downloadClawhubZip(owner: string, slug: string): Promise<Uint8Array> {
  const url = `${CLAWHUB_BASE}/download?${new URLSearchParams({ slug, ownerHandle: owner })}`;
  const response = await clawhubFetch(url, 40_000);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!isZip) {
    const text = Buffer.from(bytes).toString("utf8").slice(0, 300);
    if (text.includes("public-github")) {
      throw new ClawhubError("навык лежит в GitHub и архивов не отдаёт — установите вручную", 501);
    }
    throw new ClawhubError(`ClawHub вернул не архив: ${text}`, 502);
  }
  return bytes;
}
