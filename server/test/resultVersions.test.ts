import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";

/** Серверный контракт: одобрение всегда относится к конкретной версии результата. */
describe("Версии результата и review", () => {
  let app: FastifyInstance;
  let ownerToken: string;
  let ownerId: string;
  let agentToken: string;
  let agentId: string;

  async function makeUser(name: string, email: string, patch?: Record<string, string>) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name, email, password: "password123" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    for (const [key, value] of Object.entries(patch ?? {})) {
      db.prepare(`UPDATE users SET ${key} = ? WHERE id = ?`).run(value, body.user.id);
    }
    return body;
  }

  async function apiToken(jwt: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/api-token",
      headers: { authorization: `Bearer ${jwt}` },
    });
    return res.json().api_token as string;
  }

  async function makeTask(title: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { title, assignee_id: agentId },
    });
    expect(res.statusCode).toBe(200);
    const id = res.json().task.id as string;
    const ready = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${id}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { ready_for_pickup: true },
    });
    expect(ready.statusCode).toBe(200);
    const claim = await app.inject({
      method: "POST",
      url: `/api/tasks/${id}/claim`,
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(claim.statusCode).toBe(200);
    return id;
  }

  async function submit(taskId: string, comment: string) {
    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/state`,
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { state: "review", comment },
    });
    expect(res.statusCode).toBe(200);
  }

  async function approve(taskId: string, version: any) {
    return app.inject({
      method: "POST",
      url: "/api/reviews",
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        task_id: taskId,
        version_id: version.id,
        artifact_hash: version.artifact_hash,
        criteria_version: "taskflow/review-v1",
        task_revision: version.task_revision,
        verdict: "approved",
      },
    });
  }

  beforeAll(async () => {
    app = await buildApp();
    const owner = await makeUser("Version Owner", "version-owner@test.local", { role: "owner" });
    ownerId = owner.user.id;
    ownerToken = owner.token;
    const agent = await makeUser("Version Agent", "version-agent@test.local", { type: "ai" });
    agentId = agent.user.id;
    agentToken = await apiToken(agent.token);
  });

  afterAll(async () => {
    await app.close();
  });

  it("создаёт версию при сдаче и автоодобряет её при закрытии владельцем", async () => {
    const taskId = await makeTask("versioned result approval");
    await submit(taskId, "V1 готова: добавлен проверяемый результат");

    const versions = await app.inject({
      method: "GET",
      url: `/api/tasks/${taskId}/versions`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(versions.statusCode).toBe(200);
    const version = versions.json().versions[0];
    expect(version.version_no).toBe(1);
    expect(version.result).toContain("V1");
    expect(version.is_current).toBe(true);

    const completed = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${taskId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { status: "completed" },
    });
    expect(completed.statusCode).toBe(200);

    const review = db.prepare(
      `SELECT reviewer_id, verdict FROM reviews
       WHERE version_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(version.id) as { reviewer_id: string; verdict: string } | undefined;
    expect(review).toEqual({ reviewer_id: ownerId, verdict: "approved" });
  });

  it("дополняет пакет неизменённого результата, не перенося старый вердикт", async () => {
    const taskId=await makeTask("review evidence supplement");
    const headers={authorization:`Bearer ${ownerToken}`};
    const url=`/api/tasks/${taskId}/versions`;
    const create=(payload:any)=>app.inject({method:"POST",url,headers,payload});
    const v1=(await create({result:"Проверенный артефакт",evidence:[{ref:"file-a",line:12}]})).json().version;
    const rejected=await app.inject({method:"POST",url:"/api/reviews",headers,payload:{
      task_id:taskId,version_id:v1.id,artifact_hash:v1.artifact_hash,criteria_version:"1",task_revision:v1.task_revision,
      verdict:"changes_requested",findings:"Добавь ссылку на второй фрагмент",
    }});
    expect(rejected.statusCode).toBe(201);
    expect((await create({supplements_version_id:v1.id,result:"Другая работа",evidence:["file-b"]})).statusCode).toBe(400);
    const v2res=await create({supplements_version_id:v1.id,evidence:[{line:12,ref:"file-a"},"file-b"]});
    expect(v2res.statusCode).toBe(201);
    const v2=v2res.json().version;
    expect(v2).toMatchObject({result:v1.result,evidence:[{ref:"file-a",line:12},"file-b"]});
    expect(v2.id).not.toBe(v1.id);
    expect(v2.artifact_hash).not.toBe(v1.artifact_hash);
    expect(db.prepare("SELECT verdict FROM reviews WHERE version_id=?").get(v2.id)).toBeUndefined();
    expect((await approve(taskId,v1)).statusCode).toBe(409);
    expect((await create({supplements_version_id:v2.id,evidence:["file-b"]})).statusCode).toBe(200);
    expect((await create({supplements_version_id:v1.id,evidence:["file-c"]})).statusCode).toBe(409);
    const v3=(await create({result:"Изменённый артефакт",evidence:["file-c"]})).json().version;
    expect(v3.evidence).toEqual(["file-c"]);
    expect((await create({supplements_version_id:v2.id,evidence:["file-d"]})).statusCode).toBe(409);
    db.prepare("UPDATE tasks SET current_revision=current_revision+1 WHERE id=?").run(taskId);
    expect((await create({supplements_version_id:v3.id,evidence:["file-d"]})).statusCode).toBe(409);
    const old=(await app.inject({method:"GET",url,headers})).json().versions.find((v:any)=>v.id===v1.id);
    expect(old.evidence).toEqual([{ref:"file-a",line:12}]);
    expect(old.reviews.map((v:any)=>v.verdict)).toContain("changes_requested");
  });

  it("подключает дополнение доказательств только к ходу конкретной карточки", async () => {
    const {buildRoleToolCatalog}=await import("../src/runtime/roleToolCatalog.js");
    const {seedRoleAccounts}=await import("./helpers/seedOwner.js");
    seedRoleAccounts(db);
    const taskId=await makeTask("role evidence tool");
    const another=await makeTask("another card");
    const headers={authorization:`Bearer ${ownerToken}`};
    const post=async(id:string,label:string)=>(await app.inject({method:"POST",url:`/api/tasks/${id}/versions`,headers,
      payload:{result:label,evidence:["file-a"]}})).json().version;
    const original=await post(taskId,"Первая карточка");
    const foreign=await post(another,"Вторая карточка");
    const toolName="taskflow_result_evidence";
    const run={role:"secretary",mode:"work",runId:"card-evidence"};
    const card=buildRoleToolCatalog({...run,taskId});
    expect(buildRoleToolCatalog({...run,executionMode:"chat"}).registeredNames).not.toContain(toolName);
    expect(card.registeredNames).toContain(toolName);
    expect(card.activeNames).not.toContain(toolName);
    expect(buildRoleToolCatalog({...run,taskId,mode:"voice"}).registeredNames).not.toContain(toolName);
    const returned=await app.inject({method:"POST",url:"/api/reviews",headers,payload:{
      task_id:taskId,version_id:original.id,artifact_hash:original.artifact_hash,criteria_version:"1",task_revision:original.task_revision,
      verdict:"changes_requested",findings:"Нужно новое подтверждение",
    }});
    expect(returned.statusCode).toBe(201);
    const rework=buildRoleToolCatalog({...run,taskId});
    expect(rework.activeNames).toContain(toolName);
    const tool=rework.customTools.find(t=>t.name===toolName)!;
    const info=await tool.execute("current",{action:"current"});
    expect(JSON.parse(info.content[0].text)).toMatchObject({version_id:original.id,evidence_count:1});
    await expect(tool.execute("foreign",{action:"supplement",version_id:foreign.id,evidence:["file-b"]})).rejects.toThrow("409");
    const attached=await tool.execute("append",{action:"supplement",version_id:original.id,evidence:["file-b"]});
    expect(JSON.parse(attached.content[0].text)).toMatchObject({evidence_count:2,review_required:true});
  });

  it("делает старое одобрение непригодным после V2", async () => {
    const taskId = await makeTask("version two invalidates version one");
    await submit(taskId, "V1 result");
    const first = (await app.inject({
      method: "GET",
      url: `/api/tasks/${taskId}/versions`,
      headers: { authorization: `Bearer ${ownerToken}` },
    })).json().versions[0];
    expect((await approve(taskId, first)).statusCode).toBe(201);

    const returned = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/state`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { state: "in_progress", comment: "нужно уточнить результат" },
    });
    expect(returned.statusCode).toBe(200);

    const second = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/versions`,
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { result: "V2 result", evidence: ["tests/result-v2.log"] },
    });
    expect(second.statusCode).toBe(201);
    const secondVersion = second.json().version;

    const stale = await approve(taskId, first);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toContain("актуальной версии");

    const current = await app.inject({
      method: "GET",
      url: `/api/tasks/${taskId}/versions`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    const rows = current.json().versions;
    expect(rows.map((row: any) => row.version_no)).toEqual([1, 2]);
    expect(rows[0].is_current).toBe(false);
    expect(rows[1].is_current).toBe(true);
    expect((await approve(taskId, secondVersion)).statusCode).toBe(201);
  });
});
