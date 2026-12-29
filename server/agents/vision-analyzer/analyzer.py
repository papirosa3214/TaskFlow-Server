"""Local-only LiveKit vision worker. The detector is supplied by the machine owner.
No model weights, raw-frame storage, remote inference or provider API are included.
"""
import asyncio
import importlib
import ipaddress
import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

class LatestFrames:
    def __init__(self): self._queue = asyncio.Queue(maxsize=1)
    @property
    def size(self): return self._queue.qsize()
    def put(self, value):
        if self._queue.full(): self._queue.get_nowait()
        self._queue.put_nowait(value)
    async def get(self): return await self._queue.get()

@dataclass(frozen=True)
class Frame:
    width: int
    height: int
    rgb: bytes

def normalize_objects(rows):
    out = []
    for row in rows:
        if len(out) >= 32: break
        try:
            label = row["label"]
            values = [float(row[k]) for k in ("confidence", "x", "y", "w", "h")]
            c,x,y,w,h = values
            if not isinstance(label,str) or not label or len(label)>80 or any(ord(v)<32 for v in label): continue
            if not all(math.isfinite(v) and 0<=v<=1 for v in values) or w<=0 or h<=0 or x+w>1.00001 or y+h>1.00001: continue
            out.append(dict(label=label,confidence=c,x=x,y=y,w=w,h=h))
        except (ValueError,TypeError,KeyError,OverflowError): continue
    return out

def private_control_url(url):
    try:
        p=urllib.parse.urlsplit(url)
        if p.username or p.password or p.query or p.fragment or p.path not in ("", "/"): return False
        if p.scheme=="https" and p.hostname and p.hostname.endswith(".ts.net"): return True
        if p.scheme!="http" or not p.hostname: return False
        if p.hostname=="127.0.0.1":return p.port==17884
        addr=ipaddress.ip_address(p.hostname)
        return addr.version==4 and any(addr in ipaddress.ip_network(n) for n in ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16","100.64.0.0/10"))
    except ValueError: return False

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl): return None

class Control:
    def __init__(self, base, secret):
        if not private_control_url(base) or len(secret)<32: raise ValueError("private control configuration required")
        self.base=base.rstrip("/")+"/api/secretary/vision/"; self.secret=secret
        self.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    def post(self, action, body=None):
        req=urllib.request.Request(self.base+action,data=json.dumps(body or {}).encode(),headers={"Authorization":"Bearer "+self.secret,"Content-Type":"application/json"},method="POST")
        try:
            with self.opener.open(req,timeout=5) as response:
                if response.status==204:return None
                data=response.read(16385)
                if len(data)>16384:raise ValueError("oversized metadata")
                return json.loads(data)
        except urllib.error.HTTPError as error:
            if action=="event" and error.code==400:return {"ok":False}
            raise

async def analyze_session(job, control, detector, local_url):
    from livekit import rtc
    if not isinstance(job.get("room"),str) or not job["room"].startswith("taskflow-vision-") or not job.get("analyzerToken"): raise ValueError("invalid vision job")
    # The media process is on this GPU machine; use its loopback signaling only.
    if local_url!="ws://127.0.0.1:17880": raise ValueError("local media signaling required")
    room=rtc.Room(); frames=LatestFrames(); stopped=asyncio.Event(); receiver=None; inference=None
    @room.on("disconnected")
    def disconnected(*_): stopped.set()
    @room.on("connection_state_changed")
    def connection_state(state):
        if state==rtc.ConnectionState.CONN_RECONNECTING: stopped.set()
    @room.on("participant_disconnected")
    def participant_left(participant):
        if participant.identity.startswith("camera-"): stopped.set()
    @room.on("track_subscribed")
    def subscribed(track,publication,participant):
        nonlocal receiver
        if receiver or not participant.identity.startswith("camera-") or publication.source!=rtc.TrackSource.SOURCE_CAMERA or track.kind!=rtc.TrackKind.KIND_VIDEO:return
        async def receive():
            stream=rtc.VideoStream(track,capacity=1,format=rtc.VideoBufferType.RGB24)
            try:
                async for event in stream:
                    f=event.frame
                    if 0<f.width<=1920 and 0<f.height<=1920:
                        frames.put(Frame(f.width,f.height,bytes(f.data)))
            finally:
                await stream.aclose();stopped.set()
        receiver=asyncio.create_task(receive())
    async def process():
        nonlocal inference
        seq=0
        while not stopped.is_set():
            f=await asyncio.wait_for(frames.get(),timeout=30 if seq==0 else 15)
            inference=asyncio.create_task(asyncio.to_thread(detector,f))
            objects=await asyncio.shield(inference)
            inference=None
            if stopped.is_set():break
            seq+=1;event=dict(sequence=seq,width=f.width,height=f.height,objects=normalize_objects(objects))
            result=await asyncio.to_thread(control.post,"event",{"room":job["room"],"frame":event})
            if not result or not result.get("ok"):break
            if stopped.is_set():break
            await room.local_participant.publish_data(json.dumps(event,separators=(",",":")),reliable=False,topic="taskflow.vision.objects")
            await asyncio.sleep(.2)
    processor=waiter=None
    try:
        await asyncio.wait_for(room.connect(local_url,job["analyzerToken"]),timeout=12)
        processor=asyncio.create_task(process());waiter=asyncio.create_task(stopped.wait())
        done,_=await asyncio.wait([processor,waiter],return_when=asyncio.FIRST_COMPLETED)
        if processor in done:processor.result()
    finally:
        stopped.set()
        for task in (processor,waiter,receiver):
            if task:task.cancel()
        await asyncio.gather(*(task for task in (processor,waiter,receiver) if task),return_exceptions=True)
        await room.disconnect()
        # A native GPU operation cannot be interrupted safely. Finish at most one
        # in-flight inference before claiming another session; never emit it.
        if inference is not None: await asyncio.gather(inference,return_exceptions=True)

async def main():
    control=Control(os.environ["VISION_CONTROL_URL"],os.environ["VISION_ANALYZER_SECRET"])
    detector=importlib.import_module(os.environ["VISION_DETECTOR_MODULE"]).detect
    local_url=os.environ.get("VISION_LOCAL_SIGNAL_URL","ws://127.0.0.1:17880")
    while True:
        try:
            job=await asyncio.to_thread(control.post,"claim")
            if job:await analyze_session(job,control,detector,local_url)
        except Exception as error:
            # Never include tokens, frames, or arbitrary request details in logs.
            print("vision worker retry:",type(error).__name__,flush=True)
        await asyncio.sleep(1)
if __name__=="__main__": asyncio.run(main())
