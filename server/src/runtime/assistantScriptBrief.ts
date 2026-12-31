export const ASSISTANT_SCRIPT = "taskflow_script";
const MAX_CHARS=1100, MAX_ROWS=8;
const fields=["path","file","file_id","line","line_number","start_line","end_line","offset","status","branch","git_status"];
const collections=["items","matches","lines","results"];
const own=(o:object,k:string)=>Object.hasOwn(o,k);

function clip(value:string,n:number) {
  return value.length<=n ? value : value.slice(0,n-1).replace(/[\uD800-\uDBFF]$/,"")+"…";
}

export function scriptOperation(args:unknown) {
  const operation=(args as {operation?:unknown}|null)?.operation;
  return operation==="locate_project" || operation==="grep" || operation==="jq_file" || operation==="jq" || operation==="code" || operation==="describe" ? operation : null;
}

export function scriptLabel(args:unknown) {
  const operation=scriptOperation(args);
  if(operation==="locate_project") return "Найти рабочую копию проекта";
  if(operation==="grep") return "Найти совпадения в файлах";
  if(operation==="jq_file") return "Обработать файл скриптом";
  if(operation==="jq") return "Обработать данные скриптом";
  if(operation==="code") return "Обработать данные в Code Mode";
  if(operation==="describe") return "Уточнить доступные операции Code Mode";
  return "Запустить скрипт";
}

export function assistantScriptBrief(operation:string, output:unknown[]):string {
  const single=output.length===1 ? output[0] : null;
  let rows:Array<unknown>=output;
  let source:Record<string,unknown>|undefined;
  if (Array.isArray(single)) rows=single;
  else if (single && typeof single==="object") {
    const record=single as Record<string,unknown>;
    const collection=collections.find(k=>own(record,k) && Array.isArray(record[k]));
    if(collection) {
      rows=record[collection] as unknown[];
      source=Object.fromEntries(fields.filter(k=>own(record,k)).map(k=>[k,record[k]]));
    }
  }

  let clipped=false;
  function compact(value:unknown,level=0):unknown {
    if(typeof value==="string") {
      const result=clip(value,level===0?240:180);
      clipped ||= result!==value;
      return result;
    }
    if(!value || typeof value!=="object") return value;
    if(level>1) {clipped=true;return "…";}
    if(Array.isArray(value)) {
      clipped ||= value.length>4;
      return value.slice(0,4).map(v=>compact(v,level+1));
    }
    const o=value as Record<string,unknown>;
    const keys=Object.keys(o);
    const ordered=[...fields.filter(k=>own(o,k)),...keys.filter(k=>!fields.includes(k))];
    clipped ||= ordered.length>10;
    return Object.fromEntries(ordered.slice(0,10).map(k=>{
      clipped ||= k.length>32;
      const v=o[k];
      if(typeof v==="string" && (k==="path" || k==="file" || k==="file_id")) {
        const part=clip(v,320);
        clipped ||= part!==v;
        return [k,part];
      }
      return [clip(k,32),compact(v,level+1)];
    }));
  }
  const header={operation,total:rows.length};
  const items:unknown[]=[];
  // Separate measured count from the top-level counters supplied by a script.
  // Limit the serialized JSON, not only character lengths before escaping.
  const sourceCandidate=source&&Object.keys(source).length?compact(source):undefined;
  const sourceSafe=sourceCandidate && JSON.stringify(sourceCandidate).length<=520?sourceCandidate:undefined;
  clipped ||= !!sourceCandidate && !sourceSafe;
  function render() {
    return JSON.stringify({...header, shown:items.length, truncated:clipped||rows.length>items.length,
      ...(sourceSafe?{source:sourceSafe}:{}),items});
  }
  for(const row of rows.slice(0,MAX_ROWS)) {
    items.push(compact(row));
    if(render().length>MAX_CHARS-1) {
      items.pop();
      clipped=true;
      if(row && typeof row==="object" && !Array.isArray(row)) {
        const refs=Object.fromEntries(fields.filter(k=>own(row,k)).map(k=>[k,(row as Record<string,unknown>)[k]]));
        if(Object.keys(refs).length) {
          items.push(compact(refs));
          if(render().length<=MAX_CHARS-1) continue;
          items.pop();
        }
      }
      break;
    }
  }
  return render();
}

// Contextual code search: retain exact source lines or an explicit range reference.
// Never apply the compact jq/log preview's per-string ellipsis to source code.
export type GrepContextWindow = {
  path:string; start_line:number; end_line:number; match_lines:number[]; text:string;
};
const GREP_CONTEXT_CHARS=3800;
export function grepContextBrief(result:{matches:unknown[];windows:GrepContextWindow[];truncated:boolean}):string {
  const refs=result.windows.map(({text,...ref})=>({...ref,omitted:true as const}));
  const items:Array<GrepContextWindow | (Omit<GrepContextWindow,"text">&{omitted:true})>=[...refs];
  const render=()=>JSON.stringify({operation:"grep",total:result.matches.length,
    shown:items.filter(i=>"text" in i).length,
    truncated:result.truncated || items.length<refs.length || items.some(i=>"omitted" in i),
    items,omitted_windows:refs.length-items.filter(i=>"text" in i).length});
  // Keep as many complete reference records as possible, even before adding text.
  while(items.length && render().length>GREP_CONTEXT_CHARS) items.pop();
  for(let i=0;i<items.length;i++){
    const ref=items[i];
    items[i]=result.windows[i];
    if(render().length>GREP_CONTEXT_CHARS) items[i]=ref;
  }
  return render();
}
