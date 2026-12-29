import { describe, expect, it, vi } from "vitest";
import { publicIconHost, iconCandidate, SiteIconCache, loadSiteIcon } from "./sourceIcons.js";
const png=Buffer.from("89504e470d0a1a0a00000000", "hex");
describe("web source icons",()=>{
 it("accepts only a hostname, not a URL, IP, private name, port or credentials",()=>{
  expect(publicIconHost("www.Pravo.ru")).toBe("www.pravo.ru");
  for(const host of ["http://example.org/a","127.0.0.1","100.64.1.2","example.org:8080","secret.local","x.internal","x.example.org@evil.com","localhost","a.test","example.org.","[::1]"])expect(publicIconHost(host)).toBeNull();
 });
 it("only accepts declared icon paths on the same HTTPS origin",()=>{
  const html=`<link href="/assets/icon.png" rel="shortcut icon"><link rel="icon" href="https://evil.org/icon.png">`;
  expect(iconCandidate(html,"example.org")).toBe("https://example.org/assets/icon.png");
  expect(iconCandidate(`<link rel="icon" href="https://evil.org/x">`,"example.org")).toBeNull();
 });
 it("rejects private DNS and mixed public/private DNS before requesting any resource",async()=>{
  const request=vi.fn();
  expect(await loadSiteIcon("example.org",{resolve:async()=>["93.184.216.34","127.0.0.1"],request})).toBeNull();
  expect(request).not.toHaveBeenCalled();
 });
 it("falls back from standard ico to a declared icon and pins each request to the resolved IPv4",async()=>{
  const request=vi.fn(async(url:string,ip:string)=>{expect(ip).toBe("93.184.216.34");return url.endsWith("/favicon.ico")?null:url.endsWith("/assets/icon.png")?{type:"image/png",data:png}:{type:"text/html",data:Buffer.from(`<link rel="icon" href="/assets/icon.png">`)};});
  expect(await loadSiteIcon("example.org",{resolve:async()=>["93.184.216.34"],request})).toEqual(png.toString("base64"));
  expect(request).toHaveBeenCalledTimes(3);
 });
 it("handles a real BMP favicon mislabeled ICO and safe www redirect, not redirects to another domain",async()=>{
  const bmp=Buffer.from("424d3803000000000000360000002800","hex");
  const resolve=vi.fn(async()=>["93.184.216.34"]);
  const request=vi.fn(async(url:string)=>url.startsWith("https://example.org/")?{type:"",data:Buffer.alloc(0),redirect:"https://www.example.org/favicon.ico"}:{type:"image/x-icon",data:bmp});
  expect(await loadSiteIcon("example.org",{resolve,request})).toBe(bmp.toString("base64"));
  expect(resolve).toHaveBeenCalledWith("www.example.org");
  const malicious=vi.fn(async()=>({type:"",data:Buffer.alloc(0),redirect:"https://evil.org/favicon.ico"}));
  expect(await loadSiteIcon("example.org",{resolve,request:malicious})).toBeNull();
  expect(malicious.mock.calls.length).toBe(2);
 });
 it("does not return HTML, SVG or invalid images as an icon",async()=>{
  const request=vi.fn(async()=>({type:"image/svg+xml",data:Buffer.from("<svg/>")}));
  expect(await loadSiteIcon("example.org",{resolve:async()=>["93.184.216.34"],request})).toBeNull();
 });
 it("deduplicates parallel and subsequent requests by normalized hostname",async()=>{
  const fetch=vi.fn(async()=>"image"); const cache=new SiteIconCache(fetch);
  expect(await Promise.all([cache.get("WWW.Example.org"),cache.get("www.example.org")])).toEqual(["image","image"]);
  expect(await cache.get("www.example.org")).toBe("image");expect(fetch).toHaveBeenCalledTimes(1);
 });
});
