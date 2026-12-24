import phoneSpec from "./openui/openui-spec.json" with {type:"json"};
import {compileNativeOpenUI,nativeProgram} from "./openUINative.js";
// OpenUI Lang → existing TaskFlow widgets. No client runtime or tool execution.
import { createParser, type LibraryJSONSchema, type ElementNode } from "@openuidev/lang-core";
import { ALL_WIDGET_TYPE_SPECS, validateWidgetBlock } from "./widgetContract.js";

type Widget = Record<string, unknown>;
export interface OpenUICompilation { widgets: Widget[]; errors: string[] }
const specs = ALL_WIDGET_TYPE_SPECS.filter(spec => !spec.toolOnly);
const componentName = (type: string) => type.split("_").map(p => p[0].toUpperCase()+p.slice(1)).join("");
const byName = new Map(specs.map(spec => [componentName(spec.type), spec]));
const refs = [...byName.keys()].map(name => ({$ref:"#/$defs/"+name}));
const schema: LibraryJSONSchema = {
  $defs: Object.fromEntries([
    ["Stack", {type:"object",properties:{children:{type:"array",items:{anyOf:[...refs,{$ref:"#/$defs/Stack"}]}}},required:["children"]}],
    ...[...byName.keys()].map(name => [name,{type:"object",properties:{data:{type:"object",additionalProperties:true}},required:["data"]}]),
  ]),
  properties: Object.fromEntries(["Stack",...byName.keys()].map(name => [name,{$ref:"#/$defs/"+name}])),
};
const parser = createParser(schema,"Stack");
const cache = new Map<string,OpenUICompilation>();
const MAX_PROGRAM = 48_000;
const MAX_WIDGETS = 24;
const MAX_DEPTH = 20;
const object = (value:unknown):value is Widget => !!value && typeof value==="object" && !Array.isArray(value);
const AST_KINDS = new Set(["Comp","Str","Num","Bool","Null","Arr","Obj","Ref","Ph","StateRef","RuntimeRef","BinOp","UnaryOp","Ternary","Member","Index","Assign"]);
function staticData(value:unknown, depth=0):boolean {
  if(depth>MAX_DEPTH) return false;
  if(typeof value==="number") return Number.isFinite(value);
  if(value===null || ["string","boolean"].includes(typeof value)) return true;
  if(Array.isArray(value)) return value.length<=1000 && value.every(v=>staticData(v,depth+1));
  if(!object(value)) return false;
  if(typeof value.k==="string" && AST_KINDS.has(value.k)) return false;
  return Object.keys(value).length<=100 && Object.values(value).every(v=>staticData(v,depth+1));
}
function validateData(widget:Widget):string[] {
  const errors=validateWidgetBlock(widget).map(p=>p.path+": "+p.message);
  const spec=specs.find(s=>s.type===widget.type)!;
  for(const field of spec.required) {
    if(Array.isArray(widget[field]) && widget[field].length===0) errors.push(field+": нужен непустой список");
  }
  if(widget.type==="form" && Array.isArray(widget.fields)) {
    for(const field of widget.fields) {
      if(!object(field)) { errors.push("form.fields: элемент — объект {name,label,kind}"); continue; }
      if(!["text","number","select"].includes(String(field.kind))) errors.push("form.fields: kind — text, number или select");
      if(field.kind==="select" && (!Array.isArray(field.options) || field.options.length===0)) errors.push("form.fields: у select нужен непустой options");
    }
  }
  if(widget.type==="chart") {
    if(widget.kind!==undefined && !["bar","line"].includes(String(widget.kind))) errors.push("chart.kind: bar или line");
    for(const point of Array.isArray(widget.points)?widget.points:[]) {
      if(!object(point) || typeof point.x!=="string" || typeof point.y!=="number" || !Number.isFinite(point.y)) errors.push("chart.points: x — строка, y — конечное число");
    }
  }
  return errors;
}
export function compileOpenUI(program:string):OpenUICompilation {
  const native=nativeProgram(program);
  if(native){const result=compileNativeOpenUI(native.library,native.program);return {widgets:result.widget?[result.widget as unknown as Widget]:[],errors:result.errors};}

  const known=cache.get(program);
  if(known) return structuredClone(known);
  if(typeof program!=="string" || program.length>MAX_PROGRAM) return {widgets:[],errors:["OpenUI: программа слишком большая"]};
  let result:OpenUICompilation;
  try {
    const parsed=parser.parse(program);
    const errors=parsed.meta.errors.map(e=>e.message);
    if(parsed.meta.incomplete || parsed.meta.unresolved.length) errors.push("OpenUI: незавершённая программа");
    if(parsed.queryStatements.length || parsed.mutationStatements.length || Object.keys(parsed.stateDeclarations).length || parsed.rootExpression) errors.push("OpenUI: только готовые данные, без Query/Mutation/выражений");
    if(!parsed.root) errors.push("OpenUI: не найден root");
    const widgets:Widget[]=[];
    /**
     * Превращает элемент программы в виджет. Возвращает null, когда элемент —
     * контейнер (Stack на верхнем уровне, Panel, Tabs): их дети попадают в
     * результат сами, а контейнер либо исчезает (Stack), либо становится
     * блоком с вложенными виджетами (panel, tabs) — владелец 11.12.2026.
     */
    const build=(node:ElementNode,depth:number,insideContainer:boolean):Widget|null=>{
      if(depth>MAX_DEPTH) { errors.push("OpenUI: слишком сложная композиция");return null; }
      if(!node || node.type!=="element" || node.partial || node.hasDynamicProps) { errors.push("OpenUI: компонент не завершён или содержит выражение");return null; }
      if(node.typeName==="Stack") {
        if(insideContainer) { errors.push("Stack: вложенный Stack не нужен — перечисли блоки в одном месте");return null; }
        if(!Array.isArray(node.props.children)) {errors.push("Stack: children должен быть списком");return null;}
        for(const child of node.props.children) {
          const widget=build(child as ElementNode,depth+1,true);
          if(widget) widgets.push(widget);
        }
        return null;
      }
      const spec=byName.get(node.typeName);
      if(!spec || !object(node.props.data) || !staticData(node.props.data)) {errors.push("OpenUI: неизвестный компонент или неверные данные");return null;}
      const widget:Widget={type:spec.type,...node.props.data};
      if(widget.type!==spec.type) {errors.push("OpenUI: данные не могут подменять тип компонента");return null;}
      // Вложенные блоки: у panel — children, у tabs — children каждой вкладки.
      // Собираем их тем же путём, что и блоки верхнего уровня, и оставляем
      // в данных виджета готовыми объектами: клиент рисует их тем же рендером.
      if(spec.nested) {
        const collect=(list:unknown):Widget[]=>Array.isArray(list)
          ? list.map(child=>build(child as ElementNode,depth+1,true)).filter((child):child is Widget=>!!child)
          : [];
        if(spec.nested==="tabs") {
          widget.tabs=Array.isArray(widget.tabs)
            ? widget.tabs.map(tab=>object(tab) ? {...tab, children: collect(tab.children)} : tab)
            : [];
        } else {
          widget.children=collect(widget.children);
        }
      }
      errors.push(...validateData(widget));
      // New generated plans are message checklists, never implicit submissions
      // of a role's work item matched only by its title.
      if(widget.type === "checklist" && Array.isArray(widget.items)) {
        widget.items = widget.items.map((item, index) => ({...item, key: "openui:" + index}));
      }
      return widget;
    };
    if(parsed.root && errors.length===0) {
      const root=build(parsed.root,0,false);
      if(root) widgets.push(root);
    }
    if(widgets.length>=MAX_WIDGETS) errors.push("OpenUI: слишком много блоков");
    if(widgets.length===0 && errors.length===0) errors.push("OpenUI: нет компонентов");
    result={widgets:errors.length?[]:widgets,errors};
  } catch(error) {
    result={widgets:[],errors:["OpenUI: "+(error instanceof Error?error.message:String(error))]};
  }
  if(cache.size>=32) cache.delete(cache.keys().next().value!);
  cache.set(program,result);
  return structuredClone(result);
}

/** Same fence spelling in normalization and the live v1 projection. */
export function isOpenUIFence(source:string):boolean {
  const head=source.split("\n",1)[0].trim();
  return head.startsWith("```") && head.slice(3).trim().toLowerCase()==="openui";
}

/** Legacy chat OpenUI is retired. Keep its source as code, never as a widget. */
function mapLegacyOpenUIFences(text:string, convert:(block:string[],closed:boolean)=>string[]):string {
  if(!/```[ \t]*openui/i.test(text)) return text;
  const lines=text.split("\n"),out:string[]=[];
  for(let i=0;i<lines.length;i++){
    if(!lines[i].trim().startsWith("```")){out.push(lines[i]);continue;}
    let end=i+1;
    while(end<lines.length&&!lines[end].trim().startsWith("```"))end++;
    const closed=end<lines.length;
    const block=lines.slice(i,closed?end+1:lines.length);
    out.push(...(isOpenUIFence(lines[i])?convert(block,closed):block));
    i=end;
  }
  return out.join("\n");
}
export function retireLegacyOpenUIFences(text:string):string {
  return mapLegacyOpenUIFences(text,([, ...body])=>["```text",...body]);
}

/** Only an ordinal reservation for already saved mixed messages. Never renders or
 * exposes a legacy checklist action. Labelled catalog programs were not counted
 * by the old checklist API, so they don't own a checklist ordinal. */
export function legacyOpenUISlotCount(program:string):number {
  if(nativeProgram(program))return 0;
  const result=compileOpenUI(program);
  return result.errors.length?0:result.widgets.length;
}
export function retiredOpenUIForChecklist(text:string):string {
  return mapLegacyOpenUIFences(text,(block,closed)=>{
    if(!closed)return [];
    return Array.from({length:legacyOpenUISlotCount(block.slice(1,-1).join("\n"))},()=>"```widget\n{}\n```");
  });
}

/** Pinned Swift SDK catalog. Existing role files are never silently rewritten. */
let instructionCache: string | undefined;
export function openUIInstruction():string {
  if(instructionCache!==undefined) return instructionCache;
  instructionCache = [
    "Учитывай цель текущего запроса. Для короткого ответа подходит обычный текст. Для новых интерактивных ответов на iPhone используй только ограду ```openui-swift. Открывающая и закрывающая ограды на отдельных строках.",
    "Внутри — OpenUI Lang, корень " + phoneSpec.root + ". Не вызывай инструменты, Query и Mutation. Используй проверенные данные. Компонент Card не используй; для структуры подходят Col, Row и Divider. Для локального ввода объяви $переменную, для ответа агенту используй @ToAssistant. Не запрашивай секреты.",
    "```openui-swift\n$name = \"\"\nroot = Col([Input($name, \"Имя\"), Button(\"Отправить\", @ToAssistant(\"Имя\", $name))])\n```",
    Object.entries(phoneSpec.components).filter(([name])=>name!=="Card").map(([,c])=>c.signature).join("\n"),
    "Ограда ```openui без -swift и маркер @library не поддерживаются в чатах. Если SDK не выражает ответ, дай его обычным Markdown.",
  ].join("\n\n");
  return instructionCache;
}
