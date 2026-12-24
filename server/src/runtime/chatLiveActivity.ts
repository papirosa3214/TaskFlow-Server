/** Короткая серверная проекция комнаты роли. Никаких команд, аргументов,
 * вывода инструментов и содержимого размышлений в ActivityKit. */
import { isRawEnvelopeText, sessionDisplayText } from '../lib/displayText.js';
export type ChatActivitySnapshot = {
 title:string; working:boolean; turnID:string; startedAt:number;
 actionTitle:string; actionSymbol:string; explanation:string|null;
 avatarSlug:string; planDone:number; planTotal:number; agents:number; queued:number;
};
function stamp(value:unknown):number {
 const ms=typeof value==='number'?value:Date.parse(String(value??''));
 return Number.isFinite(ms)?ms/1000:0;
}
function shown(value:unknown):string|null {
 if(typeof value!=='string'||!value.trim()||/^[{[]/.test(value.trim())||isRawEnvelopeText(value))return null;
 const text=sessionDisplayText(value).trim();
 return text&&!isRawEnvelopeText(text)?[...text].slice(0,280).join(''):null;
}
// Копия правил RoleActionPresentation: одно и то же имя и значок, без
// передачи команды или пути на экран блокировки.
function tool(raw:string, detail?:string|null):[string,string] {
 const name=raw.toLowerCase().replace('mcp__taskflow__','taskflow_');
 if(name==='taskflow_use_skill')return ['Использует навык','book.closed'];
 if(name==='read'&&detail&&/(?:^|\/)skills\/[a-z][a-z0-9-]*\/SKILL\.md$/.test(detail))return ['Читает инструкцию навыка','book.closed'];
 if(name.startsWith('taskflow_')){
  if(name.includes('kb_search'))return ['База знаний','books.vertical'];
  if(name.includes('recall'))return ['Поиск в памяти','brain'];
  if(name.includes('remember'))return ['Память','brain'];
  if(name.includes('doc_')||name.endsWith('_docs'))return ['Документация','doc.text'];
  if(name.includes('subtask_done')||name.includes('taskflow_state'))return ['Сдача результата','checkmark.circle'];
  if(name.includes('comment'))return ['Комментарий','text.bubble'];
  return ['Трекер','checklist'];
 }
 switch(name){
 case 'read':case 'read_file':return ['Чтение','doc.text'];
 case 'write':case 'write_file':return ['Запись','doc.badge.plus'];
 case 'edit':case 'apply_patch':return ['Правка','pencil.line'];
 case 'grep':case 'glob':case 'find':case 'search':return ['Поиск','magnifyingglass'];
 case 'ls':return ['Папка','folder'];case 'web_search':case 'web_fetch':case 'web':return ['Веб','globe'];
 case 'test':return ['Тесты','checkmark.seal'];case 'build':return ['Сборка','hammer'];case 'git':return ['Git','arrow.triangle.branch'];
 case 'bash':case 'exec_command':case 'run':return shell(detail);
 default:return ['Действие','gearshape'];
 }
}
function shell(command?:string|null):[string,string] {
 const fallback:[string,string]=['Команда','terminal'];
 if(!command||command.includes('<<')||command.includes('$(')||command.includes('`'))return fallback;
 const segments:string[]=[];let current='',quote='',escaped=false;
 for(const char of command){
  if(escaped){current+=char;escaped=false;continue;}
  if(char==='\\'){current+=char;escaped=true;continue;}
  if(quote){current+=char;if(char===quote)quote='';}
  else if(char==='"'||char==="'"){quote=char;current+=char;}
  else if(';&|\n'.includes(char)){if(current.trim())segments.push(current);current='';}
  else current+=char;
 }
 if(quote||escaped)return fallback;if(current)segments.push(current);
 const actions:Array<[string,string]>=[];
 for(const segment of segments){
  const words=segment.trim().split(/\s+/),exe=words[0].split('/').at(-1);let action:[string,string];
  if(['cd','pwd','echo','printf','true'].includes(exe??''))continue;
  if(segment.includes('>'))return fallback;
  if(['cat','head','tail','less'].includes(exe??''))action=['Чтение','doc.text'];
  else if(['rg','grep','find','fd'].includes(exe??''))action=['Поиск','magnifyingglass'];
  else if(exe==='ls')action=['Папка','folder'];
  else if(exe==='git')action=['Git','arrow.triangle.branch'];
  else if(exe==='xcodebuild')action=words.some(w=>['test','test-without-building'].includes(w))?['Тесты','checkmark.seal']:['Сборка','hammer'];
  else if(exe==='swift'){
   if(!words.includes('test')&&!words.includes('build'))return fallback;
   action=words.includes('test')?['Тесты','checkmark.seal']:['Сборка','hammer'];
  }else if(['npm','pnpm','yarn','npx'].includes(exe??'')){
   if(words.some(w=>['test','vitest','jest','playwright'].includes(w)))action=['Тесты','checkmark.seal'];
   else if(words.includes('build')||words.includes('tsc'))action=['Сборка','hammer'];else return fallback;
  }else return fallback;
  if(!actions.some(a=>a[0]===action[0]))actions.push(action);
 }
 return actions.length?[actions.map(a=>a[0]).join(' · '),actions[0][1]]:fallback;
}
function base(title:string):ChatActivitySnapshot {
 return {title:[...title].slice(0,250).join(''),working:false,turnID:'',startedAt:0,actionTitle:'Работа завершена',actionSymbol:'checkmark',explanation:null,avatarSlug:'secretary',planDone:0,planTotal:0,agents:0,queued:0};
}
export function roomActivity(title:string,turns:any[],composer:any,plans:any[]):ChatActivitySnapshot {
 const result=base(title||'Чат');
 const active=(composer.running??[]).filter((r:any)=>r.state==='working');
 result.working=turns.length>0||active.length>0;result.agents=active.length;result.queued=composer.queued?.length??0;
 const turn=turns.at(-1);
 if(turn){
  result.turnID=turn.turn_id??turn.started_at;result.startedAt=stamp(turn.started_at);
  result.avatarSlug=String(turn.user_id??'').replace(/^role[_-]/,'');
  const items=turn.items??[];
  for(const item of items)if(item.kind==='text')result.explanation=shown(item.text)??result.explanation;
  const current=[...items].reverse().find((i:any)=>(i.kind==='step'||i.kind==='thinking')&&i.status==='running');
  [result.actionTitle,result.actionSymbol]=current?.kind==='thinking'?['Размышления','brain']:current?tool(current.tool,current.detail):['Ответ','text.bubble'];
 }else if(result.working){result.actionTitle='Агенты';result.actionSymbol='person.2';}
 for(const p of plans.filter(p=>p.status==='active'&&p.items?.length>=3)){
  result.planDone+=p.progress?.done??0;result.planTotal+=p.progress?.total??p.items.length;
 }
 return result;
}
