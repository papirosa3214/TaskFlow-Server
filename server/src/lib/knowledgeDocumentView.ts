// Сортировка и фильтры списка документов набора знаний (20.11.2026).
// Имена файлов в индексе — `taskflow-<uuid>.md`, поэтому сортировать по имени бессмысленно:
// порядок строим по заголовку заметки. Набор невелик (сотни), потому фильтруем на сервере целиком.
export type DocumentViewOptions = {
  sort?: string;
  order?: string;
  q?: string;
  project?: string;
  status?: string;
};

export const NO_PROJECT = "__none__";

type Row = { name: string; title?: string | null; project?: string | null; size?: number | null; chunk_count?: number | null; updated_at?: string | null; indexed?: boolean };

export function isDefaultView(o: DocumentViewOptions): boolean {
  return !o.q?.trim() && !o.project && (!o.status || o.status === "all") && (!o.sort || o.sort === "default");
}

const label = (r: Row) => (r.title || r.name || "").toLocaleLowerCase("ru");

export function applyDocumentView<T extends Row>(rows: T[], o: DocumentViewOptions): { rows: T[]; projects: Array<{ name: string; count: number }> } {
  // Список проектов для фильтра считаем по всем строкам: выбор проекта не должен прятать остальные.
  const counts = new Map<string, number>();
  for (const r of rows) if (r.project) counts.set(r.project, (counts.get(r.project) ?? 0) + 1);
  const projects = [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name, "ru"));

  const q = (o.q ?? "").trim().toLocaleLowerCase("ru");
  let out = rows.filter((r) => {
    if (q && !label(r).includes(q) && !(r.project ?? "").toLocaleLowerCase("ru").includes(q)) return false;
    if (o.project === NO_PROJECT && r.project) return false;
    if (o.project && o.project !== NO_PROJECT && r.project !== o.project) return false;
    if (o.status === "indexed" && !r.indexed) return false;
    if (o.status === "pending" && r.indexed) return false;
    return true;
  });

  const sort = o.sort ?? "default";
  if (sort !== "default") {
    const dir = o.order === "desc" ? -1 : o.order === "asc" ? 1 : sort === "title" ? 1 : -1;
    const time = (r: Row) => { const t = Date.parse(r.updated_at ?? ""); return Number.isNaN(t) ? 0 : t; };
    const key = (r: Row): number | string => (sort === "size" ? r.size ?? 0 : sort === "chunks" ? r.chunk_count ?? 0 : sort === "updated" ? time(r) : label(r));
    out = [...out].sort((a, b) => {
      const x = key(a), y = key(b);
      const c = typeof x === "string" ? x.localeCompare(String(y), "ru") : (x as number) - (y as number);
      return c * dir;
    });
  }
  return { rows: out, projects };
}
