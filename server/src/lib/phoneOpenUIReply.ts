import {createParser, type LibraryJSONSchema} from "@openuidev/lang-core";
import spec from "./openui/openui-spec.json" with {type:"json"};

// Same pinned catalog as the SwiftUI renderer. It validates only: never run
// actions, queries or tools supplied in an answer.
// Do not change the pinned catalog shipped to iOS: historical messages still
// render with that complete library. Only newly generated programs are limited.
const newReplySchema = structuredClone(spec.schema);
delete (newReplySchema.properties as Record<string, unknown>).Card;
delete (newReplySchema.$defs as Record<string, unknown>).Card;
// Only the app's registered MapKit extension is added here. The pinned
// upstream catalog stays untouched; old clients are not prompted to emit Map.
const pointProperties = {latitude:{type:"number"},longitude:{type:"number"}};
const mapPoint = {type:"object",properties:pointProperties,required:["latitude","longitude"],additionalProperties:false};
const definitions = newReplySchema.$defs as Record<string, unknown>;
definitions.MapPoint = mapPoint;
definitions.MapMarker = {...mapPoint,properties:{...pointProperties,label:{type:"string"}},required:["latitude","longitude","label"]};
definitions.Map = {
  type:"object",
  properties:{
    markers:{type:"array",items:{$ref:"#/$defs/MapMarker"}},
    route:{type:"array",items:{$ref:"#/$defs/MapPoint"}},
  },
  required:["markers"],additionalProperties:false,
};
(newReplySchema.properties as Record<string,unknown>).Map={$ref:"#/$defs/Map"};
const parser = createParser(newReplySchema as unknown as LibraryJSONSchema, spec.root);
const maxProgram = 48_000;
const maxFences = 8;
const fence = String.fromCharCode(96).repeat(3);

export function inspectPhoneOpenUIReply(markdown:string):{programs:string[];errors:string[]} {
  if (!markdown.toLowerCase().includes("openui-swift")) return {programs:[], errors:[]};
  const programs:string[]=[];
  const errors=new Set<string>();
  let block:string[]|null=null;
  let isPhone=false;
  for (const line of markdown.replace(/\r\n/g,"\n").split("\n")) {
    const tag=line.trim();
    if (block === null) {
      if (!tag.startsWith(fence)) continue;
      isPhone=tag.toLowerCase()===fence+"openui-swift";
      block=[];
      continue;
    }
    if (!tag.startsWith(fence)) {
      if (isPhone) block.push(line);
      continue;
    }
    if (isPhone) {
      const body=block.join("\n");
      programs.push(body);
      if (tag!==fence) errors.add("invalid-closing-fence");
      if (programs.length>maxFences || body.length>maxProgram) errors.add("size-limit");
      else if (!body.trim()) errors.add("empty-program");
      else {
        try {
          const result=parser.parse(body);
          if (!result.root || result.root.typeName!==spec.root) errors.add("no-root");
          for (const error of result.meta.errors) {
            errors.add(error.code === "unknown-component" && error.component === "Card" ? "card-disabled" : error.code);
          }
          if (result.meta.unresolved.length || result.meta.incomplete) errors.add("unresolved-input");
          if (result.queryStatements.length || result.mutationStatements.length) errors.add("query-or-mutation");
          const children=result.root?.props.children;
          if (Array.isArray(children) && children.length===0) errors.add("empty-root");
        } catch { errors.add("parse-failed"); }
      }
    }
    block=null;
  }
  if (block!==null && isPhone) {
    programs.push(block.join("\n"));
    errors.add("unclosed-fence");
  }
  return {programs,errors:[...errors]};
}

const phoneBlockHeader = /^[ \t]*```openui-swift[ \t]*\r?\n/i;
const approvedPreview = new Map<string,boolean>();

/** Never let a partially parsed program show a component that the final policy rejects. */
export function mayPublishPhoneOpenUIPreview(markdown:string):boolean {
  if (!phoneBlockHeader.test(markdown)) return true;
  if (!/\r?\n[ \t]*```[ \t]*$/.test(markdown) || markdown.length>maxProgram+128) return false;
  const known = approvedPreview.get(markdown);
  if (known !== undefined) return known;
  const {programs,errors}=inspectPhoneOpenUIReply(markdown);
  const allow=programs.length===1 && errors.length===0;
  if (approvedPreview.size>=32) approvedPreview.delete(approvedPreview.keys().next().value!);
  approvedPreview.set(markdown,allow);
  return allow;
}

/** Preserve surrounding text and the source of a rejected block, but make it inert. */
export function neutralizeBlockedPhoneCards(text:string):string {
  if (!text.toLowerCase().includes("openui-swift")) return text;
  const lines=text.split("\n");
  for (let i=0;i<lines.length;i++) {
    if (!lines[i].trim().startsWith(fence)) continue;
    let end=i+1;
    while(end<lines.length && !lines[end].trim().startsWith(fence)) end++;
    if (phoneBlockHeader.test(lines[i]+"\n")) {
      const excerpt=lines.slice(i,Math.min(end+1,lines.length)).join("\n");
      // Partial data is not executable, including during cancellation/recovery.
      if (end===lines.length || inspectPhoneOpenUIReply(excerpt).errors.includes("card-disabled"))
        lines[i]=fence+"text";
    }
    i=end;
  }
  return lines.join("\n");
}

/** Structured replies can carry Markdown in reports as well as text blocks. */
export function neutralizeBlockedPhoneCardOutput<T>(value:T):T {
  if (typeof value === "string") return neutralizeBlockedPhoneCards(value) as T;
  if (Array.isArray(value)) return value.map(neutralizeBlockedPhoneCardOutput) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) =>
      [key, neutralizeBlockedPhoneCardOutput(child)])) as T;
  }
  return value;
}

/** JSON schema properties are emitted in the Swift component's positional order. */
function positionalPhoneArguments(component:string,args:string[]):string|undefined {
  const named=/^\s*([A-Za-z_]\w*)\s*:\s*/;
  if (!args.some(arg=>named.test(arg))) return args.join(",");
  if (!Object.hasOwn(newReplySchema.properties,component)) return undefined;
  const schema=definitions[component] as {properties:Record<string,unknown>;required?:string[]};
  const names=Object.keys(schema.properties);
  const values=new Map<string,string>();
  let seenNamed=false;
  let last=-1;
  for (const [index,arg] of args.entries()) {
    const prefix=named.exec(arg);
    const name=prefix?.[1] ?? names[index];
    const position=names.indexOf(name);
    const value=arg.slice(prefix?.[0].length ?? 0).trim();
    if ((!prefix && seenNamed) || position<0 || values.has(name) || !value) return undefined;
    values.set(name,value);
    last=Math.max(last,position);
    seenNamed ||= !!prefix;
  }
  if (schema.required?.some(name=>!values.has(name))) return undefined;
  return names.slice(0,last+1).map(name=>values.get(name) ?? "null").join(", ");
}

/** Walk only delimiters and calls. The SDK parser still owns expression validation. */
function rewritePhoneCalls(source:string):string|undefined {
  const tokens=[...source.matchAll(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|@?[A-Za-z_]\w*|[()[\]{},]/g)];
  const closing:Record<string,string>={"(":")","[":"]","{":"}"};
  let index=0;
  let offset=0;

  function group(end:string,depth:number,component?:string):string|undefined {
    if (depth>64) return undefined;
    const args:string[]=[];
    let part="";
    let previous:RegExpMatchArray|undefined;
    while (index<tokens.length) {
      const match=tokens[index++];
      const token=match[0];
      const gap=source.slice(offset,match.index);
      part+=gap;
      offset=match.index+token.length;
      if (token===end) {
        args.push(part);
        return component ? positionalPhoneArguments(component,args) : args.join(",");
      }
      if (token===")" || token==="]" || token==="}") return undefined;
      if (token==="," && component) {
        args.push(part);
        part="";
      } else if (Object.hasOwn(closing,token)) {
        const name=token==="(" && !gap.trim() && previous && /^@?[A-Za-z_]\w*$/.test(previous[0])
          ? previous[0] : undefined;
        const nested=group(closing[token],depth+1,name);
        if (nested===undefined) return undefined;
        part+=token+nested+closing[token];
      } else {
        part+=token;
      }
      previous=match;
    }
    return end ? undefined : part+source.slice(offset);
  }
  return group("",0);
}

export function normalizePhoneOpenUIReply(markdown:string):string {
  if (!markdown.includes(":") || !markdown.toLowerCase().includes("openui-swift")) return markdown;
  return mapPhoneOpenUIBlocks(markdown,(block)=>{
    const checked=inspectPhoneOpenUIReply(block);
    if (!checked.errors.length || checked.errors.includes("size-limit") ||
        checked.errors.includes("unclosed-fence") || checked.errors.includes("invalid-closing-fence")) return block;
    const source=checked.programs[0];
    const rewritten=rewritePhoneCalls(source);
    if (rewritten===undefined || rewritten===source) return block;
    const normalized=fence+"openui-swift\n"+rewritten+"\n"+fence;
    return inspectPhoneOpenUIReply(normalized).errors.length ? block : normalized;
  });
}

export function phoneOpenUIRepairPrompt(errors:string[]):string {
  const hints=errors.slice(0,6).join(", ");
  return [
    "Исправь первый отклонённый блок OpenUI в предыдущем ответе. Верни одну полную программу в ограде openui-swift с корнем Col и позиционными аргументами.",
    "Сохрани факты, числа, единицы измерения и ссылки на источники. Не используй неподдерживаемые компоненты или инструменты.",
    "Если не можешь исправить виджет, верни его содержание обычным Markdown. Не повторяй текст вокруг блока и не добавляй данных.",
    "Ошибки проверки: "+hints+".",
  ].join("\n");
}

/** Recover literal content when the model cannot rewrite the rejected widget. */
function readablePhoneProgram(source:string, rewrite:string):string {
  if (source.length>maxProgram) return rewrite;
  const parts:string[]=[];
  const links=new Set<string>();
  function collect(value:unknown):void {
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    if (!value || typeof value!=="object" || !("type" in value) || value.type!=="element" ||
        !("props" in value) || !value.props || typeof value.props!=="object") return;
    const {text,url,children,items}=value.props as Record<string,unknown>;
    const kind="typeName" in value ? value.typeName : undefined;
    if (kind==="Link" && typeof url==="string" && /^https?:\/\/[^\s<>]+$/i.test(url)) {
      links.add(url);
    } else if (typeof text==="string" && !text.includes(fence)) {
      parts.push(text);
    }
    collect(children);
    if (kind==="List" && Array.isArray(items)) {
      for (const item of items) {
        if (typeof item==="string" && !item.includes(fence)) parts.push("- "+item);
        else collect(item);
      }
    }
  }
  try {
    collect(parser.parse(source).root);
  } catch {
    return rewrite;
  }
  const content=rewrite || parts.join("\n\n");
  const sources=[...links].filter(url=>!content.includes(url)).map(url=>"<"+url+">");
  return [content,...sources].filter(Boolean).join("\n\n");
}

function mapPhoneOpenUIBlocks(markdown:string, transform:(block:string)=>string):string {
  const lines=markdown.replace(/\r\n/g,"\n").split("\n");
  const output:string[]=[];
  for (let i=0;i<lines.length;i++) {
    if (!lines[i].trim().startsWith(fence)) {
      output.push(lines[i]);
      continue;
    }
    let end=i+1;
    while(end<lines.length && !lines[end].trim().startsWith(fence)) end++;
    const block=lines.slice(i,end+1).join("\n");
    output.push(phoneBlockHeader.test(lines[i]+"\n") ? transform(block) : block);
    i=end;
  }
  return output.join("\n");
}

export function phoneOpenUIFailedReply(markdown:string,candidate=""):string {
  const normalized=normalizePhoneOpenUIReply(candidate);
  const repair=inspectPhoneOpenUIReply(normalized);
  let replacement=repair.programs.length===1 && !repair.errors.length
    ? fence+"openui-swift\n"+repair.programs[0]+"\n"+fence
    : normalized.includes(fence) ? "" : normalized.trim();
  let phoneCount=0;
  const output=mapPhoneOpenUIBlocks(markdown,(block)=>{
    const checked=inspectPhoneOpenUIReply(block);
    if (phoneCount<maxFences && !checked.errors.length) {
      phoneCount++;
      return block;
    }
    const repairedBlock=phoneBlockHeader.test(replacement);
    const rewritten=readablePhoneProgram(checked.programs[0] ?? "",
      repairedBlock && phoneCount>=maxFences ? "" : replacement);
    if (repairedBlock && phoneCount<maxFences) phoneCount++;
    replacement="";
    return rewritten;
  });
  return output.trim() || "Не удалось показать OpenUI. Текст ответа восстановить не удалось.";
}

export const phoneOpenUIDemoMessage=fence+"openui-swift\n"+String.raw`
root = Col([header, summary, graph, watch, timeline, form], 14)
header = Col([Title("Обзор спринта", "xl"), Text("Демонстрационные данные")], 4)
summary = Grid([closed, active, cycle], 3, 92, 8)
closed = Col([Caption("Закрыто"), Title("128", "2xl"), Caption("+14% к прошлому спринту")], 6)
active = Col([Caption("В работе"), Title("37", "2xl"), Caption("6 в риске")], 6)
cycle = Col([Caption("Цикл"), Title("2,4 д", "2xl"), Caption("−0,3 д")], 6)
graph = Col([Title("Динамика", "md"), Chart("line", [{day:"Пн",closed:18,opened:22},{day:"Вт",closed:24,opened:19},{day:"Ср",closed:15,opened:27},{day:"Чт",closed:31,opened:20},{day:"Пт",closed:40,opened:24}], "day", ["closed","opened"])], 10)
watch = Col([Title("Задачи под наблюдением", "md"), Table(["Задача","Исполнитель","Статус"], [["Экспорт CSV","Анна","В работе"],["Ретраи вебхуков","Игорь","Ревью"],["Кэш каталога","Пётр","В риске"],["Тёмная тема на iPad","Анна","Готово"]])], 8)
timeline = Col([Title("Лента спринта", "md"), Text("Релиз 3.14.0 вышел"), Text("Игорь закрыл 12 задач"), Text("Анна начала ревью ретраев")], 6)
form = Col([Caption("Тест интерактива"), Slider($threshold, 0, 100, 5, "Порог риска", "%"), Checkbox($onlyMine, "Только мои задачи")], 8)
$threshold = 70
$onlyMine = true
`.trim()+"\n"+fence;
