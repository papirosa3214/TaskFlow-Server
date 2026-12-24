import {describe,expect,it,vi} from "vitest";
import {getWebAnswer, routeWebSearch} from "../src/runtime/braveAnswers.js";

function sse(...pieces:string[]) {
  return new Response(pieces.map(content => "data: " + JSON.stringify({choices:[{delta:{content}}]}) + "\n\n").join("") +
    'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
}

describe("Brave Answers",()=>{
  it("counts one bounded search request and returns only a summary and cited sources",async()=>{
    const send=vi.fn(async()=>sse("Москва: 27 м.", "<cita", 'tion>{"number":1,"url":"https://example.test/a","snippet":"не отдаём"}</citation>',
      '<citation>{"number":2,"url":"file:///bad"}</citation>', '<usage>{"spent":100}</usage>'));
    const admit=vi.fn();
    const result=await getWebAnswer({query:"Ёлки",country:"RU"}, {key:async()=>"fixture", send, admit});
    expect(admit).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    const [url,init]=send.mock.calls[0]! as unknown as [string,RequestInit];
    expect(url).toBe("https://api.search.brave.com/res/v1/chat/completions");
    expect(JSON.parse(String(init.body))).toEqual({model:"brave",messages:[{role:"user",content:expect.stringContaining("Ёлки")}],
      stream:true,enable_citations:true,enable_research:false,country:"RU"});
    expect(result).toEqual({provider:"brave_answers",answer:"Москва: 27 м.",sources:[{number:1,url:"https://example.test/a"}],truncated:false});
  });

  it("does not fall back or retry if the provider refuses Answers",async()=>{
    const send=vi.fn(async()=>new Response("unexpected raw provider text",{status:402}));
    const legacy=vi.fn();
    await expect(routeWebSearch(true,()=>getWebAnswer({query:"Ёлки"},{key:async()=>"fixture",send,admit:()=>{}}),legacy)).rejects.toThrow("402");
    expect(send).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it("honors the model-request budget before fetch",async()=>{
    const send=vi.fn();
    await expect(getWebAnswer({query:"Ёлки"},{key:async()=>"fixture",send,admit:()=>{throw new Error("budget");}})).rejects.toThrow("budget");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects answers with no citations and interrupted streams",async()=>{
    for (const response of [sse("Без источников"), new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')]) {
      await expect(getWebAnswer({query:"Ёлки"},{key:async()=>"fixture",send:async()=>response,admit:()=>{}})).rejects.toThrow();
    }
  });

  it("caps answer text and limits sources rather than accumulating pages",async()=>{
    const cited=Array.from({length:8},(_,i)=>'<citation>'+JSON.stringify({number:i+1,url:'https://example.test/'+i})+'</citation>');
    const out=await getWebAnswer({query:"Ёлки",max_results:2},{key:async()=>"fixture",send:async()=>sse("ё".repeat(2800),...cited),admit:()=>{}});
    expect(out.answer).toHaveLength(2400);
    expect(out.truncated).toBe(true);
    expect(out.sources).toHaveLength(2);
  });
});
