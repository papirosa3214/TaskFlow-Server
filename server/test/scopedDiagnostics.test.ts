import {expect,it,vi} from "vitest";
import {publicHttpProbe,scopedDiagnosticTools} from "../src/runtime/scopedDiagnostics.js";
it('public HTTP uses an exact public IP with no redirects, credentials or body',async()=>{
 const run=vi.fn(async(_args:string[],_signal?:AbortSignal)=>"405 0 0.1 0.2");
 const resolve=vi.fn(async()=>['216.150.1.65']);
 expect(await publicHttpProbe('https://21st.dev/api/mcp','HEAD',undefined,{run,resolve})).toMatchObject({reachable:true,http_status:405});
 expect(run.mock.calls[0][0]).toEqual(expect.arrayContaining(['--resolve','21st.dev:443:216.150.1.65','--head','--output','/dev/null']));
 expect(run.mock.calls[0][0]).not.toContain('--location');
 await expect(publicHttpProbe('https://example.com','HEAD',undefined,{run,resolve:async()=>['127.0.0.1']})).rejects.toThrow('публичных');
 await expect(publicHttpProbe('https://user:pass@example.com','HEAD',undefined,{run,resolve})).rejects.toThrow('авторизации');
 expect(run).toHaveBeenCalledTimes(1);
});
it('blocked arbitrary DB, auth and file log operations are not forwarded',async()=>{
 const [d,l]=scopedDiagnosticTools();
 await expect(d.execute('x',{action:'sqlite',path:'/home/test/db',query:'SELECT * FROM users'})).rejects.toThrow('диагностика');
 await expect(l.execute('x',{path:'/home/test/.env'})).rejects.toThrow('unit');
});
