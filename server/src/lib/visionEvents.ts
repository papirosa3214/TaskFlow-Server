export interface VisionDetection {label:string;confidence:number;x:number;y:number;w:number;h:number}
export interface VisionFrame {sequence:number;width:number;height:number;objects:VisionDetection[]}
function exact(value:unknown,keys:readonly string[]):value is Record<string,unknown>{
 return !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
}
const unit=(x:unknown):x is number=>typeof x==="number"&&Number.isFinite(x)&&x>=0&&x<=1;
const dim=(x:unknown):x is number=>typeof x==="number"&&Number.isInteger(x)&&x>=1&&x<=4096;
export function parseVisionFrame(value:unknown):VisionFrame|null {
 if(!exact(value,["sequence","width","height","objects"])||typeof value.sequence!=="number"||!Number.isSafeInteger(value.sequence)||value.sequence<0||!dim(value.width)||!dim(value.height)||!Array.isArray(value.objects)||value.objects.length>32)return null;
 const objects:VisionDetection[]=[];
 for(const row of value.objects){
  if(!exact(row,["label","confidence","x","y","w","h"])||typeof row.label!=="string"||!row.label||row.label.length>80||!unit(row.confidence)||!unit(row.x)||!unit(row.y)||!unit(row.w)||!unit(row.h)||row.w===0||row.h===0||row.x+row.w>1.00001||row.y+row.h>1.00001)return null;
  objects.push({label:row.label,confidence:row.confidence,x:row.x,y:row.y,w:row.w,h:row.h});
 }
 return {sequence:value.sequence,width:value.width,height:value.height,objects};
}
