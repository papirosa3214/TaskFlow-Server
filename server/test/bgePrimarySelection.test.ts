import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { resetJevSettings, saveJevSettings } from "../src/lib/jev.js";
const getEmbeddings = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/embeddingClient.js", () => ({ getEmbeddings }));
import { selectSkillsByJev, filterMemoryByJev } from "../src/lib/memorySkillsJev.js";
beforeAll(() => { migrate(); runMigrations(); });
beforeEach(() => { resetJevSettings(); getEmbeddings.mockReset(); vi.stubGlobal("fetch", vi.fn()); });
it("BGE выбирает навык до JEV при уверенном совпадении", async () => {
 saveJevSettings({ apiKey: "fixture", skillsEnabled: true });
 const skills=[{name:"youtube-research",description:"Разбор видео YouTube"},...Array.from({length:6},(_,i)=>({name:"other-"+i,description:"несвязанный навык"}))];
 getEmbeddings.mockResolvedValue({embeddings:[[1,0],[.9,.1],[0,1],[0,1],[0,1],[0,1],[0,1],[0,1]],dim:2,durationMs:1});
 const out=await selectSkillsByJev({title:"Разбери YouTube видео",description:null},skills);
 expect(out?.has("youtube-research")).toBe(true); expect(fetch).not.toHaveBeenCalled();
});
it("память в живом ходе сразу оценивает Jev, не ожидая BGE", async () => {
 saveJevSettings({ apiKey: "fixture", memoryRecallEnabled: true });
 getEmbeddings.mockResolvedValue({embeddings:[[1,0],[.1,.9],[.95,.05]],dim:2,durationMs:1});
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(JSON.stringify({answers:{m0:{type:"noul",noul:0.01},m1:{type:"noul",noul:0.98}}}))));
 const items=[{text:"не по теме",title:"a",pinned:false},{text:"YouTube субтитры",title:"b",pinned:false}];
 const out=await filterMemoryByJev("как получить текст из YouTube",items);
 expect(out?.map(x=>x.title)).toEqual(["b"]);
 expect(fetch).toHaveBeenCalledTimes(1);
 expect(getEmbeddings).not.toHaveBeenCalled();
});
it("в чате Jev добавляет до трёх уверенно нужных навыков, сохраняя обязательные", async () => {
 saveJevSettings({ apiKey:"fixture", skillsEnabled:true });
 const skills=Array.from({length:8},(_,i)=>({name:"s"+i,description:"Навык "+i}));
 const answers=Object.fromEntries([.65,.95,.8,.99,.3].map((noul,i)=>["s"+i,{type:"noul",noul}]));
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(JSON.stringify({answers}))));
 const keep=await selectSkillsByJev({title:"Чат",description:"Собери подробный технический отчёт по данным за неделю"},skills,["s0"],"chat");
 expect([...keep!].sort()).toEqual(["s0","s2","s3","s4"]);
 expect(fetch).toHaveBeenCalledTimes(1);
 expect(getEmbeddings).not.toHaveBeenCalled();
});
it("без ответа Jev чат оставляет только обязательные, без вызова BGE",async()=>{
 saveJevSettings({apiKey:"fixture",skillsEnabled:true});
 vi.stubGlobal("fetch",vi.fn(async()=>new Response(null,{status:503})));
 const skills=Array.from({length:8},(_,i)=>({name:"s"+i,description:"Навык "+i}));
 const keep=await selectSkillsByJev({title:"Чат",description:"Разбери видео на YouTube и подготовь отчёт"},skills,["s0"],"chat");
 expect([...keep!]).toEqual(["s0"]);
 expect(getEmbeddings).not.toHaveBeenCalled();
});
