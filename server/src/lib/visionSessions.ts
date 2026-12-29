import { parseVisionFrame, parseVisionPose, type VisionFrame, type VisionPose } from "./visionEvents.js";
import { createVisionTokens, type VisionConfig } from "./visionTokens.js";

export type VisionSessionCounts={frames:number;framesWithObjects:number;poses:number;posesWithPoints:number;maxPoints:number;claimed:boolean};
type Session = { summary:VisionSessionCounts; ownerId:string; chatId:string; room:string; analyzerToken:string|null; leaseUntil:number; claimUntil:number; stopping:boolean; closing?:Promise<void>; frame?:VisionFrame; frameAt?:number; pose?:VisionPose; poseAt?:number };
const LEASE_MS = 30_000;

/** A single owner-controlled camera session. No frames, audio or recording live here. */
export class VisionSessions {
  private session: Session | null = null;
  private starting = false;
  constructor(private readonly config: VisionConfig, private readonly deleteRoom:(room:string)=>Promise<void>, private readonly now:()=>number=Date.now, private readonly onSummary?:(counts:VisionSessionCounts)=>void) {}

  async start(ownerId:string,chatId:string) {
    if(this.starting || this.session) throw new Error("vision session already active or stopping");
    this.starting=true;
    try {
      const tokens=await createVisionTokens(this.config,ownerId,chatId);
      this.session={summary:{frames:0,framesWithObjects:0,poses:0,posesWithPoints:0,maxPoints:0,claimed:false},ownerId,chatId,room:tokens.room,analyzerToken:tokens.analyzerToken,leaseUntil:this.now()+LEASE_MS,claimUntil:this.now()+LEASE_MS,stopping:false};
      return {url:tokens.url,room:tokens.room,cameraToken:tokens.cameraToken};
    } finally { this.starting=false; }
  }
  private match(ownerId:string,chatId:string,room:string) {
    const s=this.session;
    return s && s.ownerId===ownerId && s.chatId===chatId && s.room===room ? s : null;
  }
  async claim() {
    await this.sweep();
    const s=this.session;
    if(!s || s.stopping || !s.analyzerToken || s.claimUntil<=this.now()) return null;
    const analyzerToken=s.analyzerToken;s.analyzerToken=null;s.summary.claimed=true;
    return {url:this.config.url,room:s.room,analyzerToken};
  }
  async heartbeat(ownerId:string,chatId:string,room:string) {
    await this.sweep();
    const s=this.match(ownerId,chatId,room);
    if(!s || s.stopping) return false;
    s.leaseUntil=this.now()+LEASE_MS;return true;
  }
  async stop(ownerId:string,chatId:string,room:string) {
    const s=this.match(ownerId,chatId,room);
    if(!s)return false;
    await this.close(s);return true;
  }
  async sweep() {
    const s=this.session;
    if(s && (s.stopping || s.leaseUntil<=this.now() || (s.analyzerToken!==null && s.claimUntil<=this.now()))) await this.close(s);
  }
  record(room:string,value:unknown) {
    const s=this.session,frame=parseVisionFrame(value);
    if(!s||s.room!==room||s.stopping||s.leaseUntil<=this.now()||s.analyzerToken!==null||!frame||(s.frame&&frame.sequence<=s.frame.sequence))return false;
    s.frame=frame;s.frameAt=this.now();s.summary.frames++;if(frame.objects.length)s.summary.framesWithObjects++;return true;
  }
  latest(ownerId:string,chatId:string) {
    const s=this.session;
    if(!s||s.ownerId!==ownerId||s.chatId!==chatId||s.stopping||s.leaseUntil<=this.now()||!s.frame||s.frameAt===undefined||this.now()-s.frameAt>3000)return null;
    return s.frame;
  }
  recordPose(ownerId:string,chatId:string,room:string,value:unknown) {
    const s=this.match(ownerId,chatId,room),pose=parseVisionPose(value);
    if(!s||s.stopping||s.leaseUntil<=this.now()||!pose||(s.pose&&pose.sequence<=s.pose.sequence))return false;
    s.pose=pose;s.poseAt=this.now();s.summary.poses++;const n=pose.observations.reduce((a,o)=>a+o.joints.length,0);if(n)s.summary.posesWithPoints++;s.summary.maxPoints=Math.max(s.summary.maxPoints,n);return true;
  }
  latestPose(ownerId:string,chatId:string) {
    const s=this.session;
    if(!s||s.ownerId!==ownerId||s.chatId!==chatId||s.stopping||s.leaseUntil<=this.now()||!s.pose||s.poseAt===undefined||this.now()-s.poseAt>3000)return null;
    return s.pose;
  }
  active(ownerId:string,chatId:string) {
    const s=this.session;return !!s&&s.ownerId===ownerId&&s.chatId===chatId&&!s.stopping&&s.leaseUntil>this.now();
  }
  async shutdown() { if(this.session) await this.close(this.session); }
  private async close(s:Session) {
    s.stopping=true;s.analyzerToken=null;s.frame=undefined;s.frameAt=undefined;s.pose=undefined;s.poseAt=undefined;
    if(!s.closing) {
      s.closing=Promise.resolve().then(()=>this.deleteRoom(s.room)).then(()=>{if(this.session===s){this.session=null;try{this.onSummary?.({...s.summary});}catch{/* aggregate diagnostics must not block shutdown */}}}).finally(()=>{s.closing=undefined;});
    }
    await s.closing;
  }
}
