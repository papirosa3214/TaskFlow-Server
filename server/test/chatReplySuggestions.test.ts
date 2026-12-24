import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { completeChatReplySuggestions, requestReplySuggestions } from "../src/lib/chatReplySuggestions.js";

const response = (replies: unknown) =>
  new Response(JSON.stringify({done:true,message:{content:JSON.stringify({replies})}}));

it("rejects advice to the owner rather than ready owner messages", async () => {
  const replies = ["Если не помнишь фразы, просто скажи: 'Что делаем дальше?'", "Понял, теперь будем разделять роли", "Что делаем дальше?"];
  expect(await requestReplySuggestions("Подсказки путают роли", "Пришли пример подсказки", async () => response(replies)))
    .toEqual(["Что делаем дальше?"]);
});

it("keeps owner requests to the assistant", async () => {
  const replies = ["Просто скажи, что делать дальше", "Разделяй роли в подсказках", "Проверь промпт"];
  expect(await requestReplySuggestions("Исправь подсказки", "Проверю промпт", async () => response(replies)))
    .toEqual(replies);
});

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users(id TEXT, role TEXT, type TEXT);
    INSERT INTO users VALUES ('u','owner','human'),('r','hermes','ai');
    CREATE TABLE chats(id TEXT, kind TEXT, room_kind TEXT, closed_at TEXT, archived_at TEXT, task_id TEXT, call_role_id TEXT, active_session_id TEXT);
    INSERT INTO chats VALUES ('c','direct','personal',NULL,NULL,NULL,NULL,'s');
    CREATE TABLE chat_members(chat_id TEXT,member_id TEXT);
    INSERT INTO chat_members VALUES('c','u'),('c','r');
    CREATE TABLE chat_messages(id TEXT,chat_id TEXT,from_user_id TEXT,text TEXT,chat_mode TEXT,work_mode TEXT,execution_mode TEXT,task_id TEXT,partial INTEGER,stop_reason TEXT,service_turn TEXT,quick_replies TEXT,is_session_marker INTEGER);
    INSERT INTO chat_messages VALUES ('q','c','u','Как понять разницу?','work','work','chat',NULL,0,NULL,NULL,NULL,0),
      ('a','c','r','Один слой готовит данные, другой отображает.',NULL,NULL,NULL,NULL,0,NULL,NULL,'["старое"]',0);
    CREATE TABLE chat_live_drafts(turn_id TEXT,chat_id TEXT,role_id TEXT,trigger_message_id TEXT,reply_message_id TEXT,status TEXT);
    INSERT INTO chat_live_drafts VALUES('turn','c','r','q','a','saved');
    CREATE TABLE chat_questions(chat_id TEXT,status TEXT);
    CREATE TABLE secret_input_requests(chat_id TEXT,owner_id TEXT,state TEXT,expires_at TEXT);
    CREATE TABLE chat_goals(chat_id TEXT,status TEXT,dismissed_at TEXT);
  `);
  const stored = () => (db.prepare("SELECT quick_replies FROM chat_messages WHERE id='a'").get() as {quick_replies:string|null}).quick_replies;
  return {db,stored};
}

describe("быстрые ответы после итога",()=>{
  it("uses only local model and validates bounded plain text",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>response(["Приведи пример","Приведи пример","А где это видно?","другое"]));
    expect(await requestReplySuggestions("Вопрос","Обычный ответ",fetcher)).toEqual([]);
    fetcher.mockImplementation(async()=>response(["Приведи пример","Покажи отличие","Что проверить?"]));
    expect(await requestReplySuggestions("Вопрос","Обычный ответ",fetcher)).toHaveLength(3);
    expect(fetcher.mock.calls[0][0]).toBe("http://127.0.0.1:11434/api/chat");
    expect(fetcher.mock.calls[0][1]?.redirect).toBe("error");
    expect(await requestReplySuggestions("Вопрос","Обычный ответ",async()=>response(["https://example.com","cd /tmp\nls","По какому правилу?"]))).toEqual(["По какому правилу?"]);
    expect(await requestReplySuggestions("Вопрос","Обычный ответ",async()=>{throw new Error("offline")})).toEqual([]);
  });

  it("keeps the role's quick replies and appends local suggestions without duplicates, up to six",async()=>{
    const {db,stored}=fixture();
    db.prepare("UPDATE chat_messages SET quick_replies=? WHERE id='a'").run('["Вариант роли 1","Вариант роли 2","Вариант роли 3"]');
    const publish=vi.fn();
    const request=vi.fn(async()=>["вариант роли 2","Локальный 1","Локальный 2","Локальный 3"]);
    const done=completeChatReplySuggestions(db,"turn","a",publish,request);
    expect(stored()).toBe('["Вариант роли 1","Вариант роли 2","Вариант роли 3"]');
    expect(publish).not.toHaveBeenCalled();
    await done;
    expect(stored()).toBe('["Вариант роли 1","Вариант роли 2","Вариант роли 3","Локальный 1","Локальный 2","Локальный 3"]');
    expect(publish).toHaveBeenCalledWith({type:"chat:quick_replies",chat_id:"c",message_id:"a",sequence:2}, "u");
    db.close();
  });

  it("keeps role quick replies when the local model returns nothing",async()=>{
    const {db,stored}=fixture();
    db.prepare("UPDATE chat_messages SET quick_replies=? WHERE id='a'").run('["Вариант роли 1","Вариант роли 2"]');
    const publish=vi.fn();
    await completeChatReplySuggestions(db,"turn","a",publish,async()=>[]);
    expect(stored()).toBe('["Вариант роли 1","Вариант роли 2"]');
    expect(publish).not.toHaveBeenCalled();
    db.close();
  });

  it("uses local suggestions alone when the role gave no quick replies",async()=>{
    const {db,stored}=fixture();
    db.prepare("UPDATE chat_messages SET quick_replies=NULL WHERE id='a'").run();
    const publish=vi.fn();
    await completeChatReplySuggestions(db,"turn","a",publish,async()=>["Покажи на примере"]);
    expect(stored()).toBe('["Покажи на примере"]');
    expect(publish).toHaveBeenCalledWith({type:"chat:quick_replies",chat_id:"c",message_id:"a",sequence:2}, "u");
    db.close();
  });

  it("does not publish after owner replies, or after a protected prompt appears",async()=>{
    for(const sql of [
      "INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES ('next','c','u','Уже понял')",
      "INSERT INTO chat_questions VALUES ('c','open')",
      "INSERT INTO secret_input_requests VALUES ('c','u','pending','2099-01-01')",
      "UPDATE chats SET active_session_id='next' WHERE id='c'",
    ]){
      const {db,stored}=fixture();
      const publish=vi.fn();
      const done=completeChatReplySuggestions(db,"turn","a",publish,async()=>{db.exec(sql);return ["Уточни"]});
      await done;
      expect(stored()).toBe('["старое"]');
      expect(publish).not.toHaveBeenCalled();
      db.close();
    }
  });

  it("does not touch non-conversation modes or ask local model for empty answers",async()=>{
    const {db,stored}=fixture();
    db.exec("UPDATE chat_messages SET chat_mode='plan' WHERE id='q'");
    const local=vi.fn(async()=>["Уточни"]);
    await completeChatReplySuggestions(db,"turn","a",vi.fn(),local);
    expect(stored()).toBe('["старое"]');
    expect(local).not.toHaveBeenCalled();
    db.close();
  });
});

function seedPreviousTurns(db: Database.Database, withReset = false) {
  // Put the current turn at the end so sequence numbers reflect the feed.
  db.prepare("DELETE FROM chat_live_drafts").run();
  db.prepare("DELETE FROM chat_messages").run();
  const add = db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,chat_mode,execution_mode,partial,is_session_marker) VALUES(?, 'c', ?, ?, ?, 'chat', 0, ?)");
  const turn = db.prepare("INSERT INTO chat_live_drafts VALUES(?, 'c', 'r', ?, ?, 'saved')");
  for (const n of [1,2,3]) {
    add.run("u"+n,"u","Вопрос "+n,"work",0);
    add.run("r"+n,"r","Ответ "+n,null,0);
    turn.run("prev"+n,"u"+n,"r"+n);
  }
  add.run("other","someone","ЧУЖАЯ РЕПЛИКА","work",0);
  add.run("planQ","u","ПЛАН","plan",0);
  add.run("planA","r","ИТОГ ПЛАНА",null,0);
  turn.run("plan","planQ","planA");
  if (withReset) add.run("marker","r","Новая сессия",null,1);
  add.run("q","u","Последний вопрос","work",0);
  add.run("a","r","Последний ответ",null,0);
  turn.run("turn","q","a");
}

describe("локальная модель видит до трёх завершённых пар",()=>{
  it("uses only the two latest eligible preceding pairs, in chronological order",async()=>{
    const {db}=fixture();
    try {
      seedPreviousTurns(db);
      const generate=vi.fn(async()=>["Уточни"]);
      await completeChatReplySuggestions(db,"turn","a",vi.fn(),generate);
      expect(generate).toHaveBeenCalledWith("Последний вопрос","Последний ответ",[
        {prompt:"Вопрос 2",answer:"Ответ 2"},
        {prompt:"Вопрос 3",answer:"Ответ 3"},
      ]);
    } finally {db.close();}
  });

  it("does not import preceding turns across a new-session marker",async()=>{
    const {db}=fixture();
    try {
      seedPreviousTurns(db,true);
      const generate=vi.fn(async()=>["Уточни"]);
      await completeChatReplySuggestions(db,"turn","a",vi.fn(),generate);
      expect(generate).toHaveBeenCalledWith("Последний вопрос","Последний ответ",[]);
    } finally {db.close();}
  });

  it("sends a bounded chronological history only to the same loopback model, dropping an unsafe whole pair",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>response(["Продолжим"]));
    await requestReplySuggestions("Сейчас вопрос","Сейчас ответ",fetcher,[
      {prompt:"Не брать дальний ход",answer:"Дальний ответ"},
      {prompt:"Значения не нужны",answer:"Пароль здесь открытым текстом"},
      {prompt:"Про граф",answer:"Покажу отдельный экран. ".repeat(100)},
    ]);
    const body=JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    const data=JSON.parse(body.messages[1].content);
    expect(data).toMatchObject({latest:{owner_message:"Сейчас вопрос",agent_answer:"Сейчас ответ"},history:[{owner_message:"Про граф"}]});
    expect(data.history[0].agent_answer.length).toBeLessThanOrEqual(400);
    expect(JSON.stringify(data)).not.toMatch(/Пароль|дальний/i);
    expect(fetcher.mock.calls[0][0]).toBe("http://127.0.0.1:11434/api/chat");
  });
});

it("does not use a partial turn or publish if a referenced older message changes",async()=>{
  const {db,stored}=fixture();
  try {
    seedPreviousTurns(db);
    db.prepare("UPDATE chat_messages SET partial=1 WHERE id='r3'").run();
    const publish=vi.fn();
    const generate=vi.fn(async(_prompt:string,_answer:string,previous:readonly {prompt:string;answer:string}[])=>{
      expect(previous.map(pair=>pair.answer)).toEqual(["Ответ 1","Ответ 2"]);
      db.prepare("UPDATE chat_messages SET text='Редакция' WHERE id='r2'").run();
      return ["Уточни"];
    });
    await completeChatReplySuggestions(db,"turn","a",publish,generate);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  } finally {db.close();}
});

it("does not submit even the last pair if the branch changes before local generation starts",async()=>{
  const {db}=fixture();
  try {
    seedPreviousTurns(db);
    const generate=vi.fn(async()=>["Уточни"]);
    const done=completeChatReplySuggestions(db,"turn","a",vi.fn(),generate);
    db.prepare("UPDATE chats SET active_session_id='next' WHERE id='c'").run();
    await done;
    expect(generate).not.toHaveBeenCalled();
  } finally {db.close();}
});

describe("быстрые реплики принадлежат владельцу, не роли",()=>{
  it("labels the sender on both recent history and latest pair and directs the reply to the agent",async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>response(["Без моего разрешения ничего не проверяй."]));
    await requestReplySuggestions("Только после моего согласия.","Понял, не буду проверять таблицы.",fetcher,[
      {prompt:"Что ты собираешься открыть?",answer:"Только структуру таблиц."},
    ]);
    const body=JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(body.messages[0].content).toContain("сообщение ВЛАДЕЛЬЦА → АГЕНТУ");
    expect(JSON.parse(body.messages[1].content)).toEqual({
      history:[{owner_message:"Что ты собираешься открыть?",agent_answer:"Только структуру таблиц."}],
      latest:{owner_message:"Только после моего согласия.",agent_answer:"Понял, не буду проверять таблицы."},
    });
  });
  it("removes the reported agent reply and a paraphrased promise, but keeps an owner instruction",async()=>{
    const agent="Ладно, больше не буду лезть без спроса даже для проверки пустоты таблиц.";
    const fetcher=async()=>response([agent,"Хорошо, сам больше не буду открывать таблицы.","Сначала спрашивай моего разрешения."]);
    expect(await requestReplySuggestions("Не лезь в таблицы без разрешения.",agent,fetcher))
      .toEqual(["Сначала спрашивай моего разрешения."]);
  });
  it("discards assistant standby lines, allowing the owner's wait for results",async()=>{
    const choices=["Понял, ничего не делаю","Хорошо, жду твоего разрешения","Жду результат."];
    expect(await requestReplySuggestions("Всё согласовано?","Да, могу продолжать.",async()=>response(choices))).toEqual(["Жду результат."]);
  });
  it("does not swap who grants permission when the owner set that boundary",async()=>{
    const choices=["Только если ты разрешишь","Только если я разрешу"];
    expect(await requestReplySuggestions("Только после моего разрешения.","Хорошо, сначала уточню.",async()=>response(choices)))
      .toEqual(["Только если я разрешу"]);
  });
  it("filters both residual perspective errors found by the local-model probe",async()=>{
    const choices=["Сначала спроси меня","Давай я проверю","Только если разрешаешь"];
    expect(await requestReplySuggestions("Не проверяй таблицы без моего разрешения.","Ладно, понял.",async()=>response(choices)))
      .toEqual(["Сначала спроси меня"]);
  });
  it("keeps simple owner answers, corrections and direct questions",async()=>{
    const choices=["Да, только чтение.","Нет, ничего пока не проверяй.","А зачем тебе эти данные?"];
    expect(await requestReplySuggestions("Сначала согласуй.", "Можно ли посмотреть только схему?",async()=>response(choices))).toEqual(choices);
  });
  it("permits short answer choices mentioned in the agent's question",async()=>{
    const choices=["На отдельном экране","Рядом с чатом"];
    expect(await requestReplySuggestions("Нужна кнопка открытия графа.",
      "Как удобнее: на отдельном экране или рядом с чатом?",async()=>response(choices))).toEqual(choices);
  });
  it("rejects a copied past agent sentence without suppressing a real owner answer",async()=>{
    const previous=[{prompt:"Что дальше?",answer:"Результат сохранён в рабочем разделе."}];
    const choices=["Результат сохранён в рабочем разделе!", "Покажи, где сохранил."];
    expect(await requestReplySuggestions("Уточни, где результат.", "Уже доступен.",async()=>response(choices),previous))
      .toEqual(["Покажи, где сохранил."]);
  });
});

it("drops rephrased preference questions from the Assistant while retaining an owner answer", async()=>{
  const choices=["Какой жанр и настроение для плейлиста?", "Сколько треков нужно собрать?", "Хочу спокойный инди, треков двадцать"];
  expect(await requestReplySuggestions("Собери подборку в Spotify",
    "Какой жанр предпочитаешь? Сколько треков нужно?",async()=>response(choices))).toEqual([choices[2]]);
});
