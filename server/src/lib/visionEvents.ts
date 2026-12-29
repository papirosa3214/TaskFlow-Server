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

export interface VisionJoint {name:string;x:number;y:number;confidence:number}
export interface VisionPoseObservation {kind:"hand"|"person"|"animal";gesture?:string;motion?:string;joints:VisionJoint[]}
export interface VisionPose {sequence:number;width:number;height:number;observations:VisionPoseObservation[]}
const gestures=new Set(["open_palm","closed_fist","index_extended","pinch"]);
const motions=new Set(["steady_in_frame","position_changed","pose_changed"]);
export function parseVisionPose(value:unknown):VisionPose|null {
 if(!exact(value,["sequence","width","height","observations"])||typeof value.sequence!=="number"||!Number.isSafeInteger(value.sequence)||value.sequence<0||!dim(value.width)||!dim(value.height)||!Array.isArray(value.observations)||value.observations.length>6)return null;
 const observations:VisionPoseObservation[]=[];
 for(const row of value.observations){
  if(!row||typeof row!=="object"||Array.isArray(row)||Object.keys(row).some(k=>!["kind","gesture","motion","joints"].includes(k))||!["hand","person","animal"].includes(row.kind)||!Array.isArray(row.joints)||row.joints.length>25)return null;
  if(row.gesture!==undefined&&(row.kind!=="hand"||!gestures.has(row.gesture)))return null;
  if(row.motion!==undefined&&!motions.has(row.motion))return null;
  const joints:VisionJoint[]=[];const names=new Set<string>();
  for(const p of row.joints){
   if(!exact(p,["name","x","y","confidence"])||typeof p.name!=="string"||!p.name||p.name.length>60||!/^[a-zA-Z0-9]+$/.test(p.name)||names.has(p.name)||!unit(p.x)||!unit(p.y)||!unit(p.confidence))return null;
   names.add(p.name);joints.push({name:p.name,x:p.x,y:p.y,confidence:p.confidence});
  }
  observations.push({kind:row.kind,...(row.gesture===undefined?{}:{gesture:row.gesture}),...(row.motion===undefined?{}:{motion:row.motion}),joints});
 }
 return {sequence:value.sequence,width:value.width,height:value.height,observations};
}
