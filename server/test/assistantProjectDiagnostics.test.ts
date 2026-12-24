import { expect, it, vi } from "vitest";
import { projectDiagnostics } from "../src/runtime/assistantProjectDiagnostics.js";

it("lists and reads only services in the selected workspace",async()=>{
 const command=vi.fn(async(file:string,args:string[])=>{
  if(file.endsWith("journalctl"))return "started";
  if(args.includes("list-units"))return "web.service loaded active running Web\nother.service loaded active running Other";
  return "Id=web.service\nWorkingDirectory=/projects/web/server\nMainPID=20\nActiveState=active\n\nId=other.service\nWorkingDirectory=/projects/website\nMainPID=90\nActiveState=active";
 });
 const run=projectDiagnostics("/projects/web",command,async dir=>dir,vi.fn());
 expect(await run("services",{})).toEqual([{unit:"web.service",state:"active",pid:20}]);
 await expect(run("logs",{unit:"other.service"})).rejects.toThrow("рабочей папке");
 expect(await run("logs",{unit:"web.service"})).toEqual({unit:"web.service",log:"started"});
});

it("checks loopback only when the port belongs to the project process",async()=>{
 const command=vi.fn(async(file:string)=>file.endsWith("/ps")?"20 1\n21 20":
   'LISTEN 0 128 127.0.0.1:8644 0.0.0.0:* users:(("node",pid=21,fd=8))\nLISTEN 0 128 127.0.0.1:3001 0.0.0.0:* users:(("node",pid=90,fd=9))');
 const request=vi.fn(async()=>new Response(null,{status:204}));
 const run=projectDiagnostics("/projects/web",command,async dir=>dir,request);
 expect(await run("health",{pid:20,port:8644,path:"/health"})).toEqual({port:8644,path:"/health",status:204,ok:true});
 await expect(run("health",{pid:20,port:3001,path:"/health"})).rejects.toThrow("Порт");
 await expect(run("health",{pid:20,port:8644,path:"//example.org"})).rejects.toThrow("Путь");
 expect(request).toHaveBeenCalledTimes(1);
 expect(request.mock.calls[0][0]).toBe("http://127.0.0.1:8644/health");
});
