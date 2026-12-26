import type { Env } from "./contracts";
import type { StartRequest } from "./voice/callRoom";
import { askLedger, type LineStatus, type Refusal, type Reservation, type ReserveRequest } from "./voice/ledger";
import { verify } from "./voice/signature";
import { browserToken, hmacHex, networkOf, randomHex } from "./voice/token";
import { answerTwiml, hangUp, reject, sayAndHangUp } from "./voice/twiml";

export { CallRoom } from "./voice/callRoom";
export { Ledger } from "./voice/ledger";

const MAX_FORM = 32 * 1024;
const CALLS_PER_PERSON = 6;
const CALLS_PER_NETWORK = 12;
const CALL_SID = /^CA[0-9A-Za-z]{1,64}$/;

const STATUS_MS = 5_000;
const BROKEN = "Sorry, something went wrong with the line. Please try again later.";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/voice") return await only("POST", request, () => answer(request, env));
      if (pathname === "/voice/ended") return await only("POST", request, () => ended(request, env));
      if (pathname === "/api/token") return await only("POST", request, () => token(request, env));
      if (pathname === "/api/status") return await only("GET", request, () => status(env));
      const room = /^\/(relay|watch)\/([^/]+)$/.exec(pathname);
      if (room) return await only("GET", request, () => socket(request, env, room[1]!, room[2]!));
      if (/^\/(voice|relay|watch|api)(\/|$)/.test(pathname)) return new Response("not found", { status: 404 });
      return await env.ASSETS.fetch(request);
    } catch (error) {
      console.error(JSON.stringify({ at: Date.now(), ev: "error", route: pathname.split("/")[1], detail: error instanceof Error ? error.name : "unknown" }));
      return new Response("something went wrong", { status: 500 });
    }
  },
};

async function only(method: string, request: Request, go: () => Promise<Response>): Promise<Response> {
  return request.method === method ? go() : new Response("method not allowed", { status: 405, headers: { Allow: method } });
}

// Calls

async function answer(request: Request, env: Env): Promise<Response> {
  const form = await signedForm(request, env);
  if (!form) return forbidden();
  const callSid = form.CallSid ?? "";
  if (!CALL_SID.test(callSid) || !configured(env)) return xml(sayAndHangUp(BROKEN));

  try {
    const who = await identify(form, env);
    const ask: ReserveRequest = { callSid, ...who };
    const place = await askLedger<Reservation>(env, "/reserve", ask);
    if (!place.ok) return xml(reject(place.reason === "busy" ? "busy" : "rejected"));

    const viewKey = /^[0-9a-f]{32}$/.test(form.viewKey ?? "") ? form.viewKey! : null;
    const start: StartRequest = { callSid, viewKey, memoryKey: who.memoryKey, memory: place.memory };
    const started = await room(env, callSid).fetch("https://room/start", { method: "POST", body: JSON.stringify(start) });
    if (!started.ok) return xml(sayAndHangUp(BROKEN));
    return xml(answerTwiml({
      host: env.PUBLIC_HOST, callSid, voice: env.TTS_VOICE, relayToken: await hmacHex(env.APP_SECRET, callSid),
    }));
  } catch {
    return xml(sayAndHangUp(BROKEN));
  }
}

/** Turns whoever is calling into keyed hashes. The number itself goes no further than this function. */
async function identify(form: Record<string, string>, env: Env): Promise<Omit<ReserveRequest, "callSid">> {
  const from = form.From ?? "";
  const key = (text: string) => hmacHex(env.APP_SECRET, text);
  if (from.startsWith("client:")) {
    // The identity in our own token stands for the network it was given to. Several people can share one.
    const network = { key: await key(`token:${from}`), perDay: CALLS_PER_NETWORK };
    if (!/^[\w-]{1,64}$/.test(form.who ?? "")) return { limits: [network], memoryKey: null };
    const who = await key(`browser:${form.who}`);
    return { limits: [network, { key: who, perDay: CALLS_PER_PERSON }], memoryKey: who };
  }
  // Withheld numbers share one allowance, and nothing is remembered about them.
  if (!/^\+[1-9]\d{6,14}$/.test(from) || /^\+(266696687|86282452253|7378742833|2562533|8656696|464)$/.test(from)) {
    return { limits: [{ key: await key("phone:withheld"), perDay: CALLS_PER_PERSON }], memoryKey: null };
  }
  const phone = await key(`phone:${from}`);
  return { limits: [{ key: phone, perDay: CALLS_PER_PERSON }], memoryKey: phone };
}

async function ended(request: Request, env: Env): Promise<Response> {
  const form = await signedForm(request, env);
  if (!form) return forbidden();
  if (CALL_SID.test(form.CallSid ?? "")) {
    // The room settles itself by alarm if this fails, so the caller still gets a clean goodbye.
    await room(env, form.CallSid!).fetch("https://room/ended", { method: "POST" }).catch(() => null);
  }
  return xml(form.SessionStatus === "failed" ? sayAndHangUp(BROKEN) : hangUp());
}

async function socket(request: Request, env: Env, kind: string, callSid: string): Promise<Response> {
  if (kind === "relay") {
    const { pathname, search } = new URL(request.url);
    // The docs don't say which scheme is signed for a WebSocket, so either will do.
    const urls = ["wss", "https"].map((scheme) => `${scheme}://${env.PUBLIC_HOST}${pathname}${search}`);
    const ok = !!env.PUBLIC_HOST && await verify(env.TWILIO_AUTH_TOKEN, urls, {}, request.headers.get("X-Twilio-Signature"));
    if (!ok) return forbidden();
    if (!configured(env)) return new Response("not configured", { status: 503 });
  }
  if (!CALL_SID.test(callSid)) return new Response("not found", { status: 404 });
  const inner = new URL(`https://room/${kind}`);
  if (kind === "watch") inner.searchParams.set("t", new URL(request.url).searchParams.get("t") ?? "");
  return room(env, callSid).fetch(new Request(inner, { headers: request.headers }));
}

function room(env: Env, callSid: string): DurableObjectStub {
  return env.CALL_ROOM.get(env.CALL_ROOM.idFromName(callSid));
}

// The web page

async function token(request: Request, env: Env): Promise<Response> {
  if (!sameOrigin(request, env)) return json({ error: "closed" }, 403);
  if (!configured(env) || !browserReady(env)) return json({ error: "closed" }, 503);
  const network = await hmacHex(env.APP_SECRET, `ip:${networkOf(request.headers.get("CF-Connecting-IP") ?? "unknown")}`);
  const allowed = await askLedger<{ ok: true } | { ok: false; reason: Refusal }>(
    env, "/token", { ipKey: network },
  );
  if (!allowed.ok) {
    const error = allowed.reason === "budget" ? "closed" : allowed.reason;
    return json({ error }, error === "limited" ? 429 : 503);
  }
  // The same network always gets the same identity, so asking for a new token doesn't reset its daily limit.
  return json({ token: await browserToken(env, `web_${network.slice(0, 32)}`), viewKey: randomHex(16) });
}

// Remembered for a few seconds, so reloading the page over and over doesn't reach the Ledger each time.
let lastStatus: { key: string; until: number; body: LineStatus } | null = null;

async function status(env: Env): Promise<Response> {
  const phone = /^\+\d{7,15}$/.test(env.TWILIO_PHONE_NUMBER ?? "") ? { phoneNumber: env.TWILIO_PHONE_NUMBER } : {};
  if (!configured(env)) return json({ open: false, reason: "closed", ...phone });
  const key = [env.PUBLIC_HOST, env.BUDGET_USD, env.LINE_OPEN].join(" ");
  if (lastStatus?.key !== key || lastStatus.until <= Date.now()) {
    lastStatus = { key, until: Date.now() + STATUS_MS, body: await askLedger<LineStatus>(env, "/status") };
  }
  return json({ ...lastStatus.body, ...phone });
}

function sameOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (!origin || !env.PUBLIC_HOST) return false;
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.PUBLIC_HOST);
  return origin === `https://${env.PUBLIC_HOST}` || (local && origin === `http://${env.PUBLIC_HOST}`);
}

// Shared checks

/** The POST fields if Twilio signed them, otherwise null. The URL is ours, never the Host header's. */
async function signedForm(request: Request, env: Env): Promise<Record<string, string> | null> {
  const given = request.headers.get("X-Twilio-Signature");
  if (!given || !env.PUBLIC_HOST) return null;
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_FORM) return null;
  const body = await request.text();
  if (body.length > MAX_FORM) return null;
  const form: Record<string, string> = Object.fromEntries(new URLSearchParams(body));
  const { pathname, search } = new URL(request.url);
  const ok = await verify(env.TWILIO_AUTH_TOKEN, [`https://${env.PUBLIC_HOST}${pathname}${search}`], form, given);
  return ok ? form : null;
}

/** Everything a phone call needs. Anything missing keeps the line closed. */
function configured(env: Env): boolean {
  return /^[a-z0-9.-]+(:\d+)?$/i.test(env.PUBLIC_HOST ?? "")
    && [env.TWILIO_AUTH_TOKEN, env.APP_SECRET, env.TTS_VOICE, env.MODEL].every((x) => typeof x === "string" && x.trim() !== "");
}

function browserReady(env: Env): boolean {
  return [env.TWILIO_ACCOUNT_SID, env.TWILIO_API_KEY_SID, env.TWILIO_API_KEY_SECRET, env.TWILIO_TWIML_APP_SID].every(Boolean);
}

function forbidden(): Response {
  return new Response("forbidden", { status: 403 });
}

function xml(body: string): Response {
  return new Response(body, { headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" } });
}

function json(body: unknown, code = 200): Response {
  return Response.json(body, { status: code, headers: { "Cache-Control": "no-store" } });
}
