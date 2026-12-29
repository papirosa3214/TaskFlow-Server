import {canonicalToolName} from "./toolNameAliases.js";
// Подключение операций по требованию — штатный механизм Pi 0.84.4.
//
// Описания всех операций уходили модели в каждом запросе: 32–56 КБ схем на
// роль (57–113 инструментов), а роль регулярно зовёт 11–17 из них. Pi умеет
// держать в реестре все инструменты, но отдавать модели только активные
// (session.setActiveToolsByName) и расширять набор между запросами.
//
// Здесь: инструмент taskflow_tools. Он показывает индекс доступных операций
// (одна выдача на сессию — дальше индекс живёт в истории) и подключает
// нужные по именам. Права не меняются: в загрузчик попадают только
// операции, которые роль и так имеет право вызывать, а проверка прав
// остаётся в шлюзе на момент вызова.

import { Type } from "typebox";
import type { Tool } from "./universalTaskflow.js";

export const TOOL_LOADER_NAME = "taskflow_tools";

/** Операции, подключённые по требованию, должны пережить новый ход: ход роли
 *  создаёт новую сессию Pi, и без этой памяти активный набор снова сужается
 *  до ядра — роль теряет инструмент на каждом ходу. */
const onDemandByScope = new Map<string, Set<string>>();

/** Память активаций конкретной сессии/слота/режима, без переноса соседу. */
export function onDemandScopeKey(scope: {role:string;chatId?:string;taskId?:string;subtaskId?:string;runId?:string;sessionId?:string;mode?:string;ownerSession?:boolean}): string {
 return JSON.stringify([scope.role,scope.chatId??"",scope.taskId??"",scope.subtaskId??"",scope.sessionId??scope.runId??"",scope.mode??"",Boolean(scope.ownerSession)]);
}

export function rememberOnDemandTool(scope: string, name: string): void {
 const set=onDemandByScope.get(scope)??new Set<string>();
 set.add(name);
 onDemandByScope.set(scope,set);
}

export function onDemandTools(scope: string): string[] {
 return [...(onDemandByScope.get(scope)??[])];
}

const INDEX_DESCRIPTION_LIMIT = 160;

/** Категория подключения по требованию (владелец 19.11.2026): вместо списка
 *  из сотни имён — не больше десяти групп по-русски, без имён и описаний. */
export type ToolCategory = { id: string; title: string; names: string[] };

/** Поля схемы одной строкой: имя, необязательные — со знаком вопроса. */
function schemaFields(schema: any): string {
  const props = schema?.properties ?? {};
  const required = new Set<string>(Array.isArray(schema?.required) ? schema.required : []);
  const names = Object.keys(props);
  return names.length ? names.map((n) => (required.has(n) ? n : n + "?")).join(", ") : "без полей";
}

export type ToolLoader = {
  tool: Tool;
  /** Привязать живую сессию: до этого подключать нечем. */
  attach: (session: any) => void;
  /** Подключить операции к живой сессии (автоподключение по требованию). */
  activate: (names: string[]) => void;
  configureDiscovery: (additional: Tool[], expose: (names: string[]) => void, visible?: ReadonlySet<string>) => void;
};

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-zа-яё0-9_]+/i).filter((w) => w.length >= 2);
}

/** Совпадение по имени и описанию: имя весит больше — там действие. */
function score(tool: Tool, tokens: string[]): number {
  if (!tokens.length) return 0;
  const name = tool.name.toLowerCase();
  const description = (tool.description ?? "").toLowerCase();
  let total = 0;
  for (const token of tokens) {
    if (name === token) total += 8;
    else if (name.includes(token)) total += 4;
    if (description.includes(token)) total += 1;
  }
  return total;
}

export function createToolLoader(options: {
  operations: Tool[];
  matchLimit?: number;
  indexLimit?: number;
  /** Ступени вместо индекса (карточка, владелец 19.11.2026): без аргументов —
   *  только категории, category — имена с полями, names — подключение. */
  staged?: boolean;
  categories?: ToolCategory[];
  /** Куда сообщить имена, подключённые этим вызовом: память сессии должна знать
   *  про них, иначе следующий ход снова начинает без инструмента. */
  onActivated?: (names: string[]) => void;
}): ToolLoader {
  const matchLimit = options.matchLimit ?? 6;
  const indexLimit = options.indexLimit ?? 120;
  const known = new Map(options.operations.map((tool) => [tool.name, tool]));
  let session: any = null;
  let expose: ((names: string[]) => void) | undefined;
  let visible: ReadonlySet<string> | undefined;
  const listed = (name:string) => !visible || visible.has(name);

  const activeNames = (): string[] => (session?.getActiveToolNames?.() ?? []) as string[];
  const isActive = (name: string): boolean => activeNames().includes(name);

  const activateNames = (names: string[]): string[] => {
    if (!session) throw new Error("Загрузчик без сессии: подключать инструменты нечем.");
    const current = activeNames();
    const next = [...new Set([...current, ...names])];
    if (next.length !== current.length) session.setActiveToolsByName(next);
    return names;
  };

  const index = (): { name: string; description: string }[] => {
    const active = new Set(activeNames());
    return [...known.values()]
      .filter((tool) => !active.has(tool.name))
      .slice(0, indexLimit)
      .map((tool) => ({
        name: tool.name,
        description: (tool.description ?? "").slice(0, INDEX_DESCRIPTION_LIMIT),
      }));
  };

  const tool: Tool = {
    name: TOOL_LOADER_NAME,
    description:
      (options.staged
        ? "Подключить операции TaskFlow, которых сейчас нет в списке инструментов. " +
          "Без аргументов — категории (не больше десяти). category — имена операций категории с полями. "
        : "Подключить операции TaskFlow, которых сейчас нет в списке инструментов. " +
          "Без параметров — показать индекс доступных операций (одна выдача на сессию). ") +
      "names — подключить операции по именам из индекса. query — подобрать по смыслу задачи. " +
      "Закрытое подключить нельзя: возможность не равна разрешению.",
    parameters: Type.Object({
      names: Type.Optional(Type.Array(Type.String(), { minLength: 1 })),
      query: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      category: Type.Optional(Type.String({ description: "категория из списка без аргументов" })),
    }),
    execute: async (_id: string, args: any) => {
      const requested = Array.isArray(args?.names) ? args.names.map((n: any) => canonicalToolName(String(n))) : [];
      const category = typeof args?.category === "string" ? args.category.trim() : "";
      const query = typeof args?.query === "string" ? args.query.trim() : "";
      if (expose && !requested.length && !query) {
        const payload = {tools:[...known.keys()].filter(listed),
          note:"Передай нужные имена в names, чтобы получить их схемы."};
        return {content:[{type:"text",text:JSON.stringify(payload)}]};
      }
      // Ступени: без аргументов — категории, с категорией — имена и поля.
      // Явный query минует ступени: это прежний подбор по смыслу.
      if (options.staged && !requested.length && !query) {
        const catalog = options.categories ?? [];
        const chosen = category ? catalog.find((item) => item.id === category || item.title === category) : null;
        if (!chosen) {
          const payload = {
            categories: catalog.map((item) => ({ id: item.id, title: item.title, count: item.names.length })),
            note: "Сначала выбери категорию (category), потом подключай операции по именам (names).",
          };
          return { content: [{ type: "text", text: JSON.stringify(payload) }], details: { categories: catalog.map((c) => c.id) } };
        }
        const fields: Record<string, string> = {};
        for (const name of chosen.names) {
          const tool = known.get(name);
          if (tool) fields[name] = schemaFields(tool.parameters);
        }
        const payload = {
          category: chosen.id,
          title: chosen.title,
          tools: chosen.names,
          fields,
          note: "Подключи нужные по именам (names) — схемы придут в следующем запросе.",
        };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], details: { category: chosen.id } };
      }
      const unknown = requested.filter((name: string) => !known.has(name));
      const wanted = requested.filter((name: string) => known.has(name));
      const tokens = words(query);
      const matched = tokens.length
        ? [...known.values()]
            .filter(tool=>listed(tool.name))
            .map((tool) => ({ tool, score: score(tool, tokens) }))
            .filter((row) => row.score > 0)
            .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
            .slice(0, Math.min(args?.limit ?? matchLimit, matchLimit))
            .map((row) => row.tool.name)
        : [];
      const toActivate = [...new Set([...wanted, ...matched])].filter((name) => !isActive(name));
      const activated = activateNames(toActivate);
      if (activated.length) options.onActivated?.(activated);
      const alreadyActive = [...new Set([...wanted, ...matched])].filter(
        (name: string) => isActive(name) && !activated.includes(name),
      );
      expose?.([...activated,...alreadyActive]);
      const payload = {
        activated,
        already_active: alreadyActive,
        unknown,
        matches: matched,
        ...(!expose ? {available:index()} : {}),
        note: activated.length
          ? "Инструменты подключены — вызывай их по именам, схема придёт в следующем запросе."
          : alreadyActive.length
            ? "Эти инструменты уже подключены — вызывай их по именам."
            : "Ничего не подключено: уточни запрос или назови операции из индекса.",
      };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], details: { activated } };
    },
  };

  return {
    tool,
    configureDiscovery: (additional, selected, names) => {
      visible = names;
      for (const entry of additional) {
        if (entry.name !== TOOL_LOADER_NAME) known.set(entry.name, entry);
      }
      expose = selected;
      tool.description = "Без аргументов покажи список доступных инструментов. Передай нужные имена в names, чтобы получить их схемы, или используй query для поиска по задаче.";
    },
    attach: (next: any) => {
      session = next;
    },
    activate: (names: string[]) => {
      if (!session) return;
      // Подключать можно только то, что роль и так имеет право: реестр роли.
      activateNames(names.filter((name) => known.has(name)));
    },
  };
}
