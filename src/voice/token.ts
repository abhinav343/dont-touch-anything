import type { Env } from "../contracts";

const encoder = new TextEncoder();
const TOKEN_SECONDS = 600;

async function hmac256(secret: string, text: string): Promise<Uint8Array> {
  if (!secret) throw new Error("missing secret");
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  return hex(await hmac256(secret, text));
}

export function randomHex(bytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A Twilio Voice access token that can only place calls to this game's TwiML app. */
export async function browserToken(env: Env, identity: string): Promise<string> {
  const { TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, TWILIO_TWIML_APP_SID } = env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_API_KEY_SID || !TWILIO_API_KEY_SECRET || !TWILIO_TWIML_APP_SID || !identity) {
    throw new Error("browser calling is not configured");
  }
  const iat = Math.floor(Date.now() / 1000);
  const header = { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" };
  const payload = {
    jti: `${TWILIO_API_KEY_SID}-${randomHex(8)}`,
    iss: TWILIO_API_KEY_SID,
    sub: TWILIO_ACCOUNT_SID,
    iat,
    exp: iat + TOKEN_SECONDS,
    grants: { identity, voice: { outgoing: { application_sid: TWILIO_TWIML_APP_SID } } },
  };
  const body = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(payload)))}`;
  return `${body}.${base64url(await hmac256(TWILIO_API_KEY_SECRET, body))}`;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** One household usually holds a whole IPv6 /64, so only the first half of the address counts. */
export function networkOf(ip: string): string {
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const gap = tail === undefined ? [] : Array<string>(Math.max(0, 8 - start.length - end.length)).fill("0");
  return [...start, ...gap, ...end].slice(0, 4).map((part) => part.replace(/^0+(?=.)/, "")).join(":");
}
