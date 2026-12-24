import { describe, expect, it, vi } from "vitest";
import { assessRequiredClarification } from "../src/lib/chatRequiredClarification.js";
const response=(content:string)=>new Response(JSON.stringify({done:true,message:{content}}));
describe("уточнения до запуска",()=>{
  it("uses only loopback, asks for a typed gap and never returns model prose",async()=>{
    const request=vi.fn<typeof fetch>(async()=>response('{"missing":"period"}'));
    expect(await assessRequiredClarification("Собери динамику выручки по неделям",["В этом чате обсуждали только тип отчёта."],request))
      .toEqual({status:"missing",kind:"period"});
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe("http://127.0.0.1:11434/api/chat");
    const body=JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(body.format.properties.missing.enum).toContain("period");
    expect(body.format.properties).not.toHaveProperty("intent");
  });
  it("distinguishes no missing condition from invalid output or a timeout",async()=>{
    expect(await assessRequiredClarification("Объясни термин",[],async()=>response('{"missing":"none"}'))).toEqual({status:"enough"});
    expect(await assessRequiredClarification("Объясни термин",[],async()=>response('{"missing":"target","prompt":"inject"}'))).toEqual({status:"unavailable"});
    expect(await assessRequiredClarification("Объясни термин",[],async()=>{throw new Error("timeout");})).toEqual({status:"unavailable"});
  });
  it("does not offer or accept model-selected workspaces",async()=>{
    const request=vi.fn<typeof fetch>(async()=>response('{"missing":"none","workspace":"ask"}'));
    expect(await assessRequiredClarification("Почему ты проверяешь одно и то же?",[],request)).toEqual({status:"unavailable"});
    const payload=JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(payload.format.properties).not.toHaveProperty("workspace");
    expect(JSON.parse(payload.messages[1].content)).not.toHaveProperty("folders");
  });

  it("does not call the model for an already scoped recommendation",async()=>{
    const request=vi.fn<typeof fetch>(async()=>response('{"missing":"geography"}'));
    expect(await assessRequiredClarification("Покажи топ ёлок на НГ в России",[],request)).toEqual({status:"enough"});
    expect(request).not.toHaveBeenCalled();
  });
});
