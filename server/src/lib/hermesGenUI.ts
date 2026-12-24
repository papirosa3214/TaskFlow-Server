import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const DIRECTIVE = /^[ \t]*::blocks\{id="([a-f0-9]{8})"\}[ \t]*\r?$/;
const ID = /^[a-f0-9]{8}$/;
const SIZE_LIMIT = 256 * 1024;
const widgetsInOriginal = /(?:\x60{3}|~{3})[ \t]*(?:widget|tf-widget|tf-json|openui)\b/i;
const unavailable = "_Доска Гермеса недоступна._";
const unsupported = "_Есть блоки Гермеса, которые TaskFlow пока не показывает._";
type BoardLoader = (id: string) => unknown;

const object = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const list = (value: unknown, limit: number) => Array.isArray(value) ? value.slice(0, limit) : [];
const plain = (value: unknown) =>
  (typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? String(value) : "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g," ").trim().slice(0,1200);
const md = (value: unknown) =>
  plain(value).replace(/[\\\x60*_{}\[\]()#+.!|<>~]/g,"\\$&").replace(/&/g,"&amp;");
const widget = (props: Record<string, unknown>) =>
  "\x60\x60\x60widget\n" + JSON.stringify(props).replace(/\x60/g,"\\u0060") + "\n\x60\x60\x60";

function renderTable(columns: string[], rows: string[][]): string {
  const row = (cells: string[]) => "| " + cells.map(md).join(" | ") + " |";
  return [row(columns), "| " + columns.map(() => "---").join(" | ") + " |", ...rows.map(row)].join("\n");
}

function boardMarkdown(data: unknown, asWidgets: boolean): string | null {
  const candidate = object(data)?.blocks ?? data;
  if (!Array.isArray(candidate)) return null;
  const output: string[] = [];
  let omitted = candidate.length > 24;
  for (const raw of candidate.slice(0,24)) {
    const b = object(raw);
    if (!b) { omitted = true; continue; }
    if (b.type === "kpis") {
      const items = list(b.items,12).flatMap(rawItem => {
        const item = object(rawItem);
        const label = plain(item?.label), value = plain(item?.value);
        return label && value ? [{label,value}] : [];
      });
      if (items.length) output.push(asWidgets
        ? widget({type:"metrics",items})
        : renderTable(["Показатель","Значение"],items.map(({label,value}) => [label,value])));
    } else if (b.type === "table") {
      const columns = list(b.columns,10).flatMap(rawColumn => {
        const c = object(rawColumn);
        const id = typeof c?.id === "string" ? c.id : "";
        return id && plain(c?.label) ? [{id,label:plain(c?.label)}] : [];
      });
      if (!columns.length) continue;
      const rows = list(b.rows,40).map(rawRow => {
        const cells = object(object(rawRow)?.cells);
        return columns.map(({id}) => {
          const value = cells && Object.hasOwn(cells,id) ? cells[id] : undefined;
          return plain(object(value)?.text ?? value).slice(0,240);
        });
      });
      const caption = md(b.caption);
      output.push((caption ? "**" + caption + "**\n\n" : "") + renderTable(columns.map(c=>c.label),rows));
    } else if (b.type === "callout") {
      const title = plain(b.title), subtitle = plain(b.text);
      if (title || subtitle) output.push(asWidgets
        ? widget({type:"card",title: title || "Примечание",subtitle})
        : "> " + (title ? "**" + md(title) + "**" : "") + (title && subtitle ? " " : "") + md(subtitle));
    } else {
      omitted = true;
    }
  }
  if (omitted) output.push(unsupported);
  return output.join("\n\n") || null;
}

/** Convert complete standalone tags, not examples inside quoted code. No markup supplied
 * by the board is executed. Do not shift existing TaskFlow widget/checklist indexes. */
export function renderHermesGenUI(text: string, load: BoardLoader): string {
  if (!text.includes("::blocks")) return text;
  const asWidgets = !widgetsInOriginal.test(text);
  let fence: {kind:string;count:number} | undefined;
  let boardCount = 0;
  const seen = new Set<string>();
  return text.split("\n").map(line => {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      const [f,tail] = [marker[1],marker[2]];
      if (!fence) fence = {kind:f[0],count:f.length};
      else if (f[0]===fence.kind && f.length>=fence.count && !tail.trim()) fence = undefined;
      return line;
    }
    const match = !fence && DIRECTIVE.exec(line);
    if (!match) return line;
    if (seen.has(match[1])) return "\n_Доска уже показана выше._\n";
    if (++boardCount > 4) return "\n" + unsupported + "\n";
    const rendered = boardMarkdown(load(match[1]),asWidgets) ?? unavailable;
    seen.add(match[1]);
    return "\n" + rendered + "\n";
  }).join("\n");
}

/** Require a real native admission for the originating TaskFlow message and a successful
 * show_blocks response in its own Hermes session. A bare tag proves no access. */
export function verifiedHermesBoard(db: Database.Database, requestId: string, boardId: string): boolean {
  if (!requestId || !ID.test(boardId)) return false;
  const sessions = db.prepare(`
    SELECT DISTINCT s.id FROM session_admissions a JOIN sessions s ON s.id=a.target_session_id
    WHERE a.request_id=? AND s.source='local' AND s.profile_name='default'
      AND s.title GLOB 'TaskFlow · Гермес *' LIMIT 2
  `).all(requestId) as {id:string}[];
  if (sessions.length !== 1) return false;
  const directive = '::blocks{id="' + boardId + '"}';
  return Boolean(db.prepare(`
    SELECT 1 FROM messages WHERE session_id=? AND role='tool' AND tool_name='show_blocks'
      AND instr(content,char(10)||?)>0
      AND content LIKE 'Drawn.%' LIMIT 1
  `).get(sessions[0].id,directive));
}

export function readGenUIBoard(root: string, id: string): unknown {
  if (!ID.test(id)) return null;
  let fd: number | undefined;
  try {
    fd = openSync(join(root,id+".json"),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink!==1 || stat.size<=0 || stat.size>SIZE_LIMIT) return null;
    const buffer = Buffer.alloc(stat.size);
    let at = 0;
    while (at < buffer.length) {
      const n = readSync(fd,buffer,at,buffer.length-at,null);
      if (!n) return null;
      at += n;
    }
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function projectHermesGenUI(text: string, requestId: string): string {
  if (!text.includes("::blocks")) return text;
  const home = join(homedir(),".hermes");
  let native: Database.Database | undefined;
  try {
    return renderHermesGenUI(text,id => {
      native ??= new Database(join(home,"state.db"),{readonly:true,fileMustExist:true,timeout:25});
      return verifiedHermesBoard(native,requestId,id)
        ? readGenUIBoard(join(home,"plugin-data","hermes-genui","blocks"),id) : null;
    });
  } catch {
    return renderHermesGenUI(text,()=>null);
  } finally {
    native?.close();
  }
}
