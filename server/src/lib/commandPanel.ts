/** Панель команд для чата: роль отдаёт только `{"command":"…","label":"…"}`,
 *  а сервер собирает HTML в одном месте. Разметка и стили — эталон владельца
 *  от 21.12.2026 (копировать 1:1): маркер tf-flat, плоские строки-кнопки
 *  с подписью-командой, окно вывода 150px с подсказкой «Вывод появится здесь».
 *  Кнопка вызывает `TaskFlow.runCommand` в приложении. */

export interface CommandPanelItem {
  command: string;
  label?: string;
  hint?: string;
  /** Почему команду нельзя превращать в кнопку (цепочка команд и т.п.). */
  error?: string;
}

export type CommandPanelInput = CommandPanelItem | CommandPanelItem[];

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Shell operators count only outside literal quotes. This is presentation validation, not a sandbox. */
function scanCommand(command:string):{cuts:Array<{at:number;size:number;op:string}>;bad:string|null}{
 const cuts:Array<{at:number;size:number;op:string}>=[];
 let quote:"'"|'"'|null=null;
 for(let i=0;i<command.length;i++){
  const c=command[i],two=command.slice(i,i+2);
  if(c==="\n"||c==="\r")return {cuts,bad:"перевод строки"};
  if(quote==="'"){if(c==="'")quote=null;continue;}
  if(c==="\\"){
   if(i+1===command.length||command[i+1]==="\n"||command[i+1]==="\r")return {cuts,bad:"незавершённое экранирование"};
   i++;continue;
  }
  if(c==="`"||two==="$(")return {cuts,bad:c==="`"?"«`»":"«$(»"};
  if(quote==='"'){if(c==='"')quote=null;continue;}
  if(c==="'"||c==='"'){quote=c;continue;}
  if(two==="&&"||c===';'){const size=two==='&&'?2:1;cuts.push({at:i,size,op:command.slice(i,i+size)});i+=size-1;continue;}
  if(c==='|'||c==='&'||two==="<("||two===">(")return {cuts,bad:`«${two==='||'?two:c}»`};
 }
 return {cuts,bad:quote?"незакрытые кавычки":null};
}
const chainError=(what:string)=>`Одна команда за раз: нашёл ${what}. Разбей на отдельные кнопки.`;
/** Текст отказа для цепочки команд; null — команда одиночная. */
export function commandChainProblem(command: string): string | null {
 const scan=scanCommand(command);
 return scan.bad?chainError(scan.bad):scan.cuts.length?chainError(`«${scan.cuts[0].op}»`):null;
}

/** Разобрать тело блока ```command-panel: JSON `{command,label,hint}`, массив таких или вся строка — команда. */
export function parseCommandPanel(body: string): CommandPanelInput | null {
  const text = (body ?? "").trim();
  if (!text) return null;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const raw = JSON.parse(text) as unknown;
      const items = (Array.isArray(raw) ? raw : [raw]).flatMap(itemsOf);
      if (items.length === 1) return items[0];
      if (items.length > 1) return items;
    } catch { /* malformed JSON-looking input is never executable */ }
    return {command:text,label:"Некорректная панель",error:"Нужен корректный JSON {command,label} или массив таких объектов."};
  }
  const items=itemsOf({command:text});
  return items.length===1?items[0]:items;
}

function itemsOf(raw: unknown): CommandPanelItem[] {
  if (!raw || typeof raw !== "object") return [];
  const o = raw as Record<string, unknown>;
  const command = typeof o.command === "string" ? o.command.trim() : "";
  if (!command) return [];
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 160) : undefined);
  const label = str(o.label);
  const hint = str(o.hint) ?? str(o.title);
  const error = commandChainProblem(command);
  if (error) {
    const scan=scanCommand(command),parts:string[]=[];
    if (!scan.bad && scan.cuts.length){
      let start=0;
      for(const cut of scan.cuts){parts.push(command.slice(start,cut.at).trim());start=cut.at+cut.size;}
      parts.push(command.slice(start).trim());
      if(parts.every(p=>p&&!commandChainProblem(p)))return parts.map(p=>({command:p,label:p.slice(0,80),hint}));
    }
    return [{ command, label, hint, error }];
  }
  return [{ command, label, hint }];
}

/** Готовый html-блок по эталону владельца: ряд кнопок и одно окно вывода 150px. */
export function commandPanelHtml(input: CommandPanelInput): string {
  const items = Array.isArray(input) ? input : [input];
  const buttons = items.map((it) => {
    const label = it.label || it.command.split("\n")[0].slice(0, 80);
    const hint = it.hint || it.command;
    return it.error
      ? `<div class="b err">${esc(label)}<small>${esc(it.error)}</small></div>`
      : `<button class="b" data-c="${esc(it.command)}">${esc(label)}<small>${esc(hint)}</small></button>`;
  }).join("\n");
  return `<!--tf-flat--><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark}
body{margin:0;padding:4px 2px;font-family:-apple-system,system-ui,sans-serif;background:transparent;color:#111}
@media (prefers-color-scheme:dark){body{color:#eee}}
.b{display:block;width:100%;text-align:left;padding:12px 14px;margin:0 0 8px;border-radius:12px;border:1px solid rgba(127,127,127,.35);background:rgba(127,127,127,.08);color:inherit;font-size:15px;font-weight:600}
.b small{display:block;font-weight:400;font-size:12px;opacity:.65;margin-top:3px}
.b:active{background:rgba(127,127,127,.22)}
.b.err{border-color:rgba(255,80,80,.5);background:rgba(255,80,80,.08)}
.out{height:150px;max-height:150px;overflow:auto;padding:10px;border-radius:10px;background:rgba(127,127,127,.12);font:12px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;opacity:.6}
.out.has{opacity:1}
</style></head><body>
${buttons}
<div class="out" id="out">Вывод появится здесь</div>
<script>
const out = document.getElementById('out');
function show(t){ out.classList.add('has'); out.textContent = t; out.scrollTop = 0; }
for (const b of document.querySelectorAll('.b[data-c]')) {
  b.addEventListener('click', async () => {
    try {
      const r = await TaskFlow.runCommand(b.dataset.c, b.textContent.trim());
      if (r.error) { show('Ошибка: ' + r.error); return; }
      show('outcome: ' + r.outcome + '  exit: ' + (r.exitCode ?? '—') + '  ' + r.durationSeconds + ' с\\n' + (r.stdout || '') + (r.stderr ? '\\n' + r.stderr : ''));
    } catch (e) { show('Ошибка: ' + e.message); }
  });
}
</script></body></html>`;
}
