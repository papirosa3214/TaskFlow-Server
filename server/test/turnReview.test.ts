// Разбор хода роли для владельца (19.11.2026): трудности хода и кандидат в
// навык. Разбор детерминированный — проверяем на фикстурах аудита, без модели.
import {beforeAll,afterAll,describe,it,expect} from 'vitest';
import {buildApp} from '../src/index.js';
import db,{withOwnerChatCreation} from '../src/db.js';
import {analyzeTurn,markTurnReviewSkillSaved,readTurnReview,saveTurnReview,detectNewSkill,skillSnapshot,type TurnReviewAudit} from '../src/lib/turnReview.js';
import {loadChatMessage} from '../src/lib/chatMessages.js';

let app:any;
beforeAll(async()=>{app=await buildApp();});
afterAll(async()=>{await app.close();});

const ok=(tool:string,operation:string|null=null):TurnReviewAudit=>({outcome:'ok',action:'tool',tool,operation,error_code:null,error_message:null,duration_ms:120});
const bad=(tool:string,operation:string|null,code:string,message:string):TurnReviewAudit=>({outcome:'error',action:'tool',tool,operation,error_code:code,error_message:message,duration_ms:90});

describe('Разбор хода: чистый ход',()=>{
  it('короткий чистый ход не даёт ничего — turn_review = null',()=>{
    const review=analyzeTurn({audits:[ok('read_file'),ok('grep','files')],steps:{duration_ms:4000,items:[]},ok:true});
    expect(review).toBeNull();
  });
  it('чистый, но длинный удачный ход — кандидат в навык без трудностей',()=>{
    const review=analyzeTurn({audits:Array.from({length:7},(_,i)=>ok(i%2?'grep':'read_file','files')),steps:{duration_ms:61000,items:[]},ok:true});
    expect(review).not.toBeNull();
    expect(review!.actions).toBe(7);
    expect(review!.errors).toBe(0);
    expect(review!.duration_ms).toBe(61000);
    expect(review!.difficulties).toEqual([]);
    expect(review!.skill_candidate).toBe(true);
    expect(review!.skill_saved).toBeNull();
  });
  it('тяжёлый ход с четырьмя отказами навыком не считается',()=>{
    const review=analyzeTurn({audits:[
      ok('read_file'),ok('read_file'),ok('read_file'),ok('read_file'),ok('read_file'),
      bad('read_file',null,'404','no such file'),bad('read_file',null,'404','no such file'),bad('read_file',null,'404','no such file'),
      bad('bash',null,'EXIT_1','command failed'),
    ],steps:{duration_ms:9000,items:[]},ok:true});
    expect(review!.errors).toBe(4);
    expect(review!.skill_candidate).toBe(false);
    expect(review!.difficulties.length).toBeGreaterThan(0);
  });
  it('ход, законченный остановкой, кандидатом не бывает',()=>{
    const review=analyzeTurn({audits:Array.from({length:8},(_,i)=>ok(i%2?'read_file':'grep','files-'+i)),steps:{duration_ms:50000,items:[]},ok:false});
    expect(review).toBeNull();
  });
});

describe('Разбор хода: трудности',()=>{
  it('отказы доступа складываются в одну трудность, обход виден по «потом прошло»',()=>{
    const review=analyzeTurn({audits:[
      bad('taskflow_github','push','403','Forbidden: no permission to push'),
      ok('taskflow_github','push'),
      bad('taskflow_github','push','AUTH_TOKEN_MISSING','token missing'),
    ],steps:{duration_ms:21000,items:[]},ok:true});
    expect(review!.errors).toBe(2);
    expect(review!.actions).toBe(3);
    expect(review!.difficulties).toHaveLength(1);
    expect(review!.difficulties[0].title).toBe('Нет доступа');
    expect(review!.difficulties[0].count).toBe(2);
    expect(review!.difficulties[0].detail).toContain('потом прошло');
    expect(review!.skill_candidate).toBe(false);
  });
  it('три одинаковых вызова подряд — «круги на одном шаге»',()=>{
    const review=analyzeTurn({audits:[
      ok('grep','files'),ok('grep','files'),ok('grep','files'),ok('grep','files'),
      ok('read_file'),
    ],steps:{duration_ms:15000,items:[]},ok:true});
    const circles=review!.difficulties.filter(d=>d.title==='Круги на одном шаге');
    expect(circles).toHaveLength(1);
    expect(circles[0].count).toBe(4);
    expect(circles[0].detail).toContain('поиск файла');
    expect(review!.skill_candidate).toBe(false);
  });
  it('404 — «не найдено», 503 — сбой внешнего сервиса, таймаут отдельно',()=>{
    const review=analyzeTurn({audits:[
      bad('read_file',null,'404','no such file'),
      bad('taskflow_composio',null,'503','upstream returned HTTP 503'),
      bad('bash',null,'TIMEOUT','command timed out'),
    ],steps:{duration_ms:30000,items:[]},ok:false});
    const titles=review!.difficulties.map(d=>d.title);
    expect(titles).toContain('Объект не найден');
    expect(titles).toContain('Сбои внешнего сервиса');
    expect(titles).toContain('Долгие ответы и таймауты');
  });
  it('трудностей не больше пяти, по убыванию count',()=>{
    const review=analyzeTurn({audits:[
      bad('a',null,'404','not found'),
      bad('b',null,'404','not found'),
      bad('c',null,'404','not found'),
      bad('d',null,'403','forbidden'),
      bad('e',null,'503','bad gateway'),
      bad('f',null,'TIMEOUT','timed out'),
      bad('g',null,'EXIT_1','failed'),
    ],steps:{duration_ms:30000,items:[]},ok:true});
    expect(review!.difficulties.length).toBeLessThanOrEqual(5);
    const counts=review!.difficulties.map(d=>d.count);
    expect([...counts].sort((a,b)=>b-a)).toEqual(counts);
    expect(review!.difficulties[0].title).toBe('Объект не найден');
  });
  it('без аудита ошибки считаются по шагам',()=>{
    const review=analyzeTurn({audits:[],steps:{duration_ms:8000,items:[
      {kind:'step',tool:'read_file',status:'error'},
      {kind:'step',tool:'grep',status:'done'},
      {kind:'text'},
    ]},ok:false});
    expect(review!.actions).toBe(2);
    expect(review!.errors).toBe(1);
  });
});

describe('Разбор хода в сообщении чата',()=>{
  it('поле turn_review уходит клиенту и хранится вместе с ответом',()=>{
    const chat='turn-review-chat';
    withOwnerChatCreation('u1',()=>db.prepare("INSERT INTO chats(id,title,kind,created_by,room_kind) VALUES(?,?,'direct','u1','personal')").run(chat,'Личная комната'));
    db.prepare('INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)').run(chat,'u1');
    const messageId='turn-review-msg';
    db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,channel) VALUES(?,?,'role_builder','Готово','chat')").run(messageId,chat);
    expect(loadChatMessage(messageId).turn_review).toBeNull();

    const review=analyzeTurn({audits:[bad('taskflow_github','push','403','forbidden'),ok('read_file')],steps:{duration_ms:5000,items:[]},ok:true});
    saveTurnReview(messageId,review);
    const seen=loadChatMessage(messageId).turn_review;
    expect(seen).toMatchObject({actions:2,errors:1,duration_ms:5000,skill_candidate:false,skill_saved:null});
    expect(seen.difficulties[0].title).toBe('Нет доступа');

    expect(markTurnReviewSkillSaved(messageId,'github-bypass')).toBe(true);
    expect(readTurnReview(loadChatMessage(messageId).turn_review)!.skill_saved).toBe('github-bypass');
  });
  it('снимок навыков роли: новый навык отличается от прежнего',()=>{
    const before=skillSnapshot('builder');
    expect(detectNewSkill('builder',before)).toBeNull();
    expect(before).toBeInstanceOf(Map);
  });
});

it('считает запросы по шагам один раз и объясняет повторные отказы',()=>{
  const step=(tool:string, status='done', output?:string)=>({kind:'step',tool,status,output});
  const fail=step('web_get','error','{"error":{"message":"HTTP 403 Forbidden","token":"private"}}');
  const review=analyzeTurn({ok:true,steps:{items:[
    step('taskflow_use_skill'),step('taskflow_recall'),step('taskflow_remember','error','permission denied'),
    step('mcp__doany__list'),step('web_search'),fail,fail,step('taskflow_kb_search'),step('taskflow_describe')
  ]}});
  expect(readTurnReview(JSON.stringify(review))?.requests).toEqual([
    'Навыки · 1 из 1\n  • Имя недоступно — применение · 1 из 1','Память · 1 из 2','MCP · 1 из 1\n  • doany — list · 1 из 1','Интернет · 1 из 3','База знаний · 1 из 1'
  ]);
  const details=review!.difficulties.map(d=>d.detail).join(' ');
  expect(details).toMatch(/web_get.*403.*×2/);
  expect(details).toContain('taskflow_remember');
  expect(details).not.toContain('private');
});
it('сохраняет единственный успешный вызов и пропускает подключение',()=>{
  const call={...ok('taskflow','taskflow_rag_search'),action:'invoke'};
  expect(analyzeTurn({ok:true,audits:[call,{...call,action:'auto_connect'}]})?.requests).toEqual(['База знаний · 1 из 1']);
});

it("объясняет запреты сервера и не принимает номер строки за HTTP-статус",()=>{
  const review=analyzeTurn({ok:true,steps:{items:[
    {kind:"step",tool:"edit",status:"error",output:"Планирование: разрешены только инструменты чтения. Для выполнения выберите режим Работа."},
    {kind:"step",tool:"bash",status:"error",output:"line 403: secret\nCommand exited with code 2"},
    {kind:"step",tool:"write",status:"error",output:"Действие не начато: поступило уточнение."},
  ]}});
  const details=review!.difficulties.map(row=>row.detail).join(" ");
  expect(details).toContain("edit — в режиме планирования доступно только чтение");
  expect(details).toContain("bash — команда завершилась с кодом 2");
  expect(details).toContain("write — поступило уточнение");
  expect(details).not.toContain("secret");
});

it("не считает незавершённый запрос успешным",()=>{
  expect(analyzeTurn({ok:false,steps:{items:[{kind:"step",tool:"web_get",status:"running"}]}})?.requests)
    .toEqual(["Интернет · 0 из 1"]);
});

it("имена ресурсов группируются по операции, без аргументов",()=>{
  const use={...ok("taskflow_use_skill"),skillName:"plan-day"};
  const mcp=ok("mcp","mcp__linear__get_issue");
  const calls=[use,{...use,outcome:"error"},mcp,ok("graft_ask"),ok("taskflow_skills"),
    {...use,skillName:"/private/notes"}];
  const result=analyzeTurn({ok:true,requestCalls:calls});
  expect(readTurnReview(JSON.stringify(result))?.requests).toEqual([
    "Навыки · 3 из 4\n  • plan-day — применение · 1 из 2\n  • Каталог навыков · 1 из 1\n  • Имя недоступно — применение · 1 из 1",
    "MCP · 2 из 2\n  • linear — get_issue · 1 из 1\n  • graft — ask · 1 из 1"
  ]);
});

it("имена ресурсов сохраняются при отказе в пакете",async()=>{
  const {createBatchTool}=await import("../src/runtime/roleToolCatalog.js");
  const batch=createBatchTool([{name:"taskflow_use_skill",execute:async()=>{throw Error("missing")}} as any]);
  const result=await batch.execute("b",{ops:[{action:"taskflow_use_skill",args:{name:"notes",task:"private"}}]});
  expect(result.details.operation_calls[0]).toMatchObject({skillName:"notes",isError:true});
  expect(JSON.stringify(result.details)).not.toContain("private");
});

it("имена ресурсов не раскрывают секрет в части имени MCP при ошибке",()=>{
  const result=analyzeTurn({ok:false,audits:[
    bad("mcp__linear__sk-EXAMPLE",null,"403","Forbidden"),
    bad("mcp","mcp__ghp_EXAMPLE__list","403","Forbidden"),
  ]});
  expect(result?.requests?.[0]).toContain("MCP · 0 из 2");
  expect(JSON.stringify(result)).not.toContain("EXAMPLE");
});
