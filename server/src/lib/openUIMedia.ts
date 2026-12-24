/** Read-only public Wikipedia metadata, never arbitrary URLs or model calls. */
export interface OpenUIMedia {title:string;image_url?:string;source_url:string;latitude?:number;longitude?:number;attribution:string}
const safeImage=(raw:unknown)=>{try{const u=new URL(String(raw));return u.protocol==='https:'&&u.hostname==='upload.wikimedia.org'?u.href:undefined;}catch{return undefined;}};
export function createOpenUIMediaResolver(fetcher:typeof fetch=fetch){
 const cache=new Map<string,{until:number;value:Promise<OpenUIMedia>}>();let active=0;
 return async function resolve(subject:string):Promise<OpenUIMedia>{
  if(typeof subject!=='string'||!subject.trim()||subject.length>200)throw Error('Неверный предмет поиска');
  const key=subject.trim();const cached=cache.get(key);if(cached&&cached.until>Date.now())return cached.value;
  if(active>=4)throw Error('Поиск занят; повторите позже');
  const value=(async()=>{
   active++;
   try{
    const request=async(url:string)=>{const response=await fetcher(url,{signal:AbortSignal.timeout(6000),headers:{'User-Agent':'TaskFlow/1.0 (native OpenUI; public Wikipedia metadata)'}});if(!response.ok)throw Error('Источник изображения временно недоступен');const text=await response.text();if(text.length>1000000)throw Error('Слишком большой ответ источника');return JSON.parse(text);};
    let page:any;
    try{page=await request('https://en.wikipedia.org/api/rest_v1/page/summary/'+encodeURIComponent(key));}
    catch(error){cache.delete(key);throw error;}
    if(!page.thumbnail?.source){
     const params=new URLSearchParams({action:'query',format:'json',formatversion:'2',generator:'search',gsrsearch:key,gsrlimit:'1',prop:'pageimages|coordinates',piprop:'thumbnail',pithumbsize:'960'});
     const found=await request('https://en.wikipedia.org/w/api.php?'+params);const first=found.query?.pages?.[0];if(first)page={...first,coordinates:Array.isArray(first.coordinates)?{lat:first.coordinates[0]?.lat,lon:first.coordinates[0]?.lon}:undefined};
    }
    const lat=page.coordinates?.lat,lon=page.coordinates?.lon;
    return {title:String(page.title??key),image_url:safeImage(page.thumbnail?.source),source_url:'https://en.wikipedia.org/wiki/'+encodeURIComponent(String(page.title??key)).replace(/%20/g,'_'),...(Number.isFinite(lat)&&Number.isFinite(lon)&&Math.abs(lat)<=90&&Math.abs(lon)<=180?{latitude:lat,longitude:lon}:{}),attribution:'Wikipedia / Wikimedia Commons — права и автор изображения указаны на странице источника'};
   }finally{active--;}
  })();
  cache.set(key,{until:Date.now()+3600000,value});if(cache.size>128)cache.delete(cache.keys().next().value!);
  try{return await value;}catch(error){cache.delete(key);throw error;}
 };
}
export const resolveOpenUIMedia=createOpenUIMediaResolver();
