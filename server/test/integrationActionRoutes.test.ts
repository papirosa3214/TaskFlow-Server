import {beforeEach,afterEach,expect,it,vi} from "vitest";
import Fastify from "fastify";
vi.mock("../src/auth.js",()=>({resolveUserId:(_app:any,token:string)=>token==="owner"?{userId:"owner",via:"device"}:token==="api"?{userId:"owner",via:"api_token"}:token==="role"?{userId:"role",via:"jwt"}:null}));
import {registerIntegrationActionRoutes} from "../src/routes/integration-actions.js";
let app:any,service:any;
beforeEach(async()=>{service={canAccess:vi.fn((id)=>id==="owner"),load:vi.fn(async()=>({id:"action",revision:1,fields:[],operations:[]})),execute:vi.fn(async()=>({id:"action",state:"succeeded"}))};app=Fastify();registerIntegrationActionRoutes(app,service);await app.ready();});
afterEach(async()=>app.close());
const url="/api/threads/chat/integration-actions/action";
it.each([undefined,"api","role"])("blocks missing/role/api-token identity %s before service calls",async token=>{
 const r=await app.inject({method:"POST",url:url+"/execute",headers:token?{authorization:"Bearer "+token}:{},payload:{operation:"send",requestId:"r",revision:1}});
 expect(r.statusCode).toBe(token?403:401);expect(service.execute).not.toHaveBeenCalled();
});
it("loads only a server descriptor for interactive owner",async()=>{const r=await app.inject({method:"GET",url,headers:{authorization:"Bearer owner"}});expect(r.statusCode).toBe(200);expect(service.load).toHaveBeenCalledWith("owner","chat","action");});
it("validates chat access before load or mutation",async()=>{service.canAccess.mockReturnValue(false);const r=await app.inject({method:"GET",url,headers:{authorization:"Bearer owner"}});expect(r.statusCode).toBe(403);expect(service.load).not.toHaveBeenCalled();});
it("does not accept resource identity or arbitrary operations in a form request",async()=>{
 for(const body of [{operation:"send",requestId:"r",revision:1,accountId:"x"},{operation:"delete",requestId:"r",revision:1}]){
 const r=await app.inject({method:"POST",url:url+"/execute",headers:{authorization:"Bearer owner"},payload:body});expect(r.statusCode).toBe(422);}
 expect(service.execute).not.toHaveBeenCalled();
});
it("passes a validated command and authenticated context",async()=>{const cmd={operation:"send",requestId:"r",revision:1};const r=await app.inject({method:"POST",url:url+"/execute",headers:{authorization:"Bearer owner"},payload:cmd});expect(r.statusCode).toBe(200);expect(service.execute).toHaveBeenCalledWith("owner","chat","action",cmd);});
