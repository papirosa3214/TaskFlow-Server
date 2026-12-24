import {describe,it,expect} from "vitest";
import {parseRemoteThreadFrame as server} from "../src/host/remoteThreadWire.js";
import {parseRemoteThreadFrame as host} from "../../host/src/remoteThreadWire.js";
describe("remote wire limits",()=>{
 it("bounds ordinary frames but permits a verified scope snapshot triple",()=>{
  const frame={type:"thread_tool_request",attemptId:"attempt",sequence:1,name:"taskflow_remote_scope_internal",args:{base:"x".repeat(400000),stage:"y".repeat(400000),live:"z".repeat(400000)}};
  for(const parse of [server,host]){
   expect(parse(JSON.stringify(frame))).not.toBeNull();
   expect(parse(JSON.stringify({...frame,name:"taskflow_recall"}))).toBeNull();
   expect(parse(JSON.stringify({...frame,args:{text:"x".repeat(4*1024*1024)}}))).toBeNull();
  }
 });
});
