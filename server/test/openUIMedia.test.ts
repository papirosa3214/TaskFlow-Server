import {it,expect,vi} from 'vitest';
import {createOpenUIMediaResolver} from '../src/lib/openUIMedia.js';
it('resolves fixed Wikipedia endpoint, keeps attribution and coalesces cache',async()=>{
 const fetcher=vi.fn(async()=>new Response(JSON.stringify({title:'Kyoto',thumbnail:{source:'https://upload.wikimedia.org/kyoto.jpg'},coordinates:{lat:35,lon:135},content_urls:{desktop:{page:'https://en.wikipedia.org/wiki/Kyoto'}}})));
 const resolve=createOpenUIMediaResolver(fetcher);
 const result=await resolve('Kyoto');expect(result.title).toBe('Kyoto');expect(result.latitude).toBe(35);expect(result.source_url).toBe('https://en.wikipedia.org/wiki/Kyoto');
 await resolve('Kyoto');expect(fetcher).toHaveBeenCalledTimes(1);expect(String(fetcher.mock.calls[0][0])).toMatch(/^https:\/\/en.wikipedia.org\/api\/rest_v1\/page\/summary\//);
});
it('rejects oversized subjects and unsafe media locations without fetching arbitrary hosts',async()=>{
 const fetcher=vi.fn(async()=>new Response(JSON.stringify({title:'Unsafe',thumbnail:{source:'http://127.0.0.1/secret'}})));
 const resolve=createOpenUIMediaResolver(fetcher);
 await expect(resolve('x'.repeat(201))).rejects.toThrow();expect(fetcher).not.toHaveBeenCalled();
 expect((await resolve('Unsafe')).image_url).toBeUndefined();
});
it('does not cache provider failures',async()=>{
 const fetcher=vi.fn(async()=>new Response('{}',{status:503}));const resolve=createOpenUIMediaResolver(fetcher);
 await expect(resolve('Kyoto')).rejects.toThrow();await expect(resolve('Kyoto')).rejects.toThrow();expect(fetcher).toHaveBeenCalledTimes(2);
});
