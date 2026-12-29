import { randomUUID } from "node:crypto";
import { AccessToken, TrackSource } from "livekit-server-sdk";

/** Separate credentials: the cloud voice agent must never receive camera frames. */
export interface VisionConfig { url: string; apiKey: string; apiSecret: string; adminUrl?:string }
export function readVisionConfig(env: NodeJS.ProcessEnv = process.env): VisionConfig | null {
  const { VISION_LIVEKIT_URL: url, VISION_LIVEKIT_API_KEY: apiKey, VISION_LIVEKIT_API_SECRET: apiSecret, VISION_LIVEKIT_ADMIN_URL: adminUrl } = env;
  if (!url || !apiKey || !apiSecret || !adminUrl || apiSecret.length < 32 || apiKey === env.LIVEKIT_API_KEY || apiSecret === env.LIVEKIT_API_SECRET) return null;
  try {
    const parsed = new URL(url);
    const admin=new URL(adminUrl);
    if(admin.protocol!=="http:"||admin.hostname!=="127.0.0.1"||!admin.port||admin.username||admin.password||admin.pathname!=="/"||admin.search||admin.hash)return null;
    // Explicit tailnet DNS endpoint only; deployment additionally verifies no public ingress/egress.
    if (parsed.protocol !== "wss:" || !parsed.hostname.endsWith(".ts.net") || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") return null;
    if (env.LIVEKIT_URL && new URL(env.LIVEKIT_URL).origin === parsed.origin) return null;
    return { url, apiKey, apiSecret,adminUrl:admin.origin };
  } catch { return null; }
}

/** Internal token pair only. The analyzer token must never be returned to the phone. */
export async function createVisionTokens(config: VisionConfig, ownerId: string, chatId: string) {
  if (!ownerId || !chatId) throw new Error("vision session requires an owner and chat");
  const room = `taskflow-vision-${randomUUID()}`;
  const camera = new AccessToken(config.apiKey, config.apiSecret, { identity: `camera-${ownerId}`, ttl: "5m", attributes: { chat_id: chatId } });
  camera.addGrant({ room, roomJoin: true, canPublish: true, canPublishSources: [TrackSource.CAMERA], canSubscribe: false, canPublishData: false });
  const analyzer = new AccessToken(config.apiKey, config.apiSecret, { identity: `analyzer-${randomUUID()}`, ttl: "5m" });
  analyzer.addGrant({ room, roomJoin: true, canPublish: false, canSubscribe: true, canPublishData: true });
  return { url: config.url, room, cameraToken: await camera.toJwt(), analyzerToken: await analyzer.toJwt() };
}
