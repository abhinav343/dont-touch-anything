/// <reference types="node" />
// Routes, through the Worker's default export, with the real CallRoom and Ledger classes
// running on a fake Durable Object state (storage and SQL backed by node:sqlite).
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class { constructor(public ctx: unknown, public env: unknown) {} },
  WorkerEntrypoint: class { constructor(public ctx: unknown, public env: unknown) {} },
}));

import * as entry from "../src/index.ts";

const HOST = "game.example";
const TOKEN = "test-auth-token";
const PHONE = "+15005550123";

function fakeState() {
  const kv = new Map<string, unknown>();
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  const sql = {
    exec(query: string, ...args: any[]) {
      let rows: any[] = [];
      if (!args.length && /;\s*\S/.test(query)) db.exec(query);
      else rows = db.prepare(query).all(...args).map((r) => ({ ...r }));
      return {
        toArray: () => rows,
        one: () => { if (rows.length !== 1) throw new Error("expected one row"); return rows[0]; },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };
  const storage = {
    sql,
    async get(k: string | string[]) {
      return Array.isArray(k) ? new Map(k.filter((x) => kv.has(x)).map((x) => [x, structuredClone(kv.get(x))])) : structuredClone(kv.get(k));
    },
    async put(k: string | Record<string, unknown>, v?: unknown) {
      for (const [a, b] of typeof k === "string" ? [[k, v] as const] : Object.entries(k)) kv.set(a, structuredClone(b));
    },
    async delete(k: string | string[]) { for (const x of [k].flat()) kv.delete(x); return true; },
    async deleteAll() { kv.clear(); },
    async list(o?: { prefix?: string }) { return new Map([...kv].filter(([k]) => k.startsWith(o?.prefix ?? ""))); },
    async setAlarm(t: number) { alarm = Number(t); },
    async getAlarm() { return alarm; },
    async deleteAlarm() { alarm = null; },
    async transaction<T>(fn: (t: unknown) => Promise<T>) { return fn(storage); },
    transactionSync<T>(fn: () => T) { return fn(); },
  };
  return {
    id: { toString: () => "id", name: "id" }, storage, kv,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    waitUntil: (p: Promise<unknown>) => void p.catch(() => {}),
    acceptWebSocket() {}, getWebSockets: () => [], getTags: () => [], setWebSocketAutoResponse() {},
  };
}

/** A namespace whose objects are real instances of the class; RPC and fetch both work. */
function namespace(cls: new (state: any, env: any) => any, env: () => unknown) {
  const objects = new Map<string, any>();
  const get = (id: { name: string }) => {
    let o = objects.get(id.name);
    if (!o) objects.set(id.name, (o = new cls(fakeState(), env())));
    return new Proxy(o, {
      get(t, p) {
        if (p === "then") return undefined;
        if (p === "fetch") return (input: any, init?: any) => t.fetch(input instanceof Request ? input : new Request(input, init));
        const v = t[p];
        return typeof v === "function" ? async (...a: unknown[]) => v.apply(t, a) : v;
      },
    });
  };
  const idFromName = (name: string) => ({ name, toString: () => name });
  return { idFromName, get, getByName: (name: string) => get(idFromName(name)), objects };
}

function makeEnv(over: Record<string, string> = {}) {
  const env: any = {
    AI: { run: async () => { throw new Error("no model in tests"); } },
    ASSETS: { fetch: async () => new Response("asset") },
    TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: TOKEN, TWILIO_API_KEY_SID: "SKtest",
    TWILIO_API_KEY_SECRET: "test-secret", TWILIO_TWIML_APP_SID: "APtest", TWILIO_PHONE_NUMBER: "+15005550006",
    PUBLIC_HOST: HOST, APP_SECRET: "test-app-secret", TTS_VOICE: "voice-1", MODEL: "@cf/zai-org/glm-4.7-flash",
    BUDGET_USD: "20", LINE_OPEN: "true", ...over,
  };
  env.CALL_ROOM = namespace((entry as any).CallRoom, () => env);
  env.LEDGER = namespace((entry as any).Ledger, () => env);
  return env;
}
const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException() {}, props: {} };
const call = (env: unknown, request: Request): Promise<Response> =>
  Promise.resolve((entry.default as any).fetch(request, env, ctx));

function twilioSign(url: string, params: Record<string, string> = {}, token = TOKEN) {
  let data = url;
  for (const k of Object.keys(params).sort()) data += k + params[k];
  return createHmac("sha1", token).update(data).digest("base64");
}
/** A signed webhook. The request arrives on another host: only PUBLIC_HOST may be used to check it. */
function webhook(path: string, params: Record<string, string>, signature?: string | null) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  const sig = signature === undefined ? twilioSign(`https://${HOST}${path}`, params) : signature;
  if (sig !== null) headers["x-twilio-signature"] = sig;
  return new Request(`https://internal.invalid${path}`, { method: "POST", headers, body: new URLSearchParams(params).toString() });
}
const voiceParams = (n = 1, from = PHONE) => ({
  CallSid: `CA${String(n).padStart(32, "0")}`, From: from, To: "+15005550006", AccountSid: "ACtest",
  CallStatus: "ringing", Direction: "inbound",
});

let lines: string[];
beforeEach(() => {
  lines = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, m).mockImplementation((...a) => void lines.push(a.map(String).join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(lines.join("\n")).not.toContain(PHONE.slice(1));
});

describe("POST /voice", () => {
  it("answers a signed call with Conversation Relay", async () => {
    const res = await call(makeEnv(), webhook("/voice", voiceParams()));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/xml/);
    const xml = await res.text();
    expect(xml).toContain("<ConversationRelay");
    expect(xml).toContain(`wss://${HOST}/relay/${voiceParams().CallSid}`);
    expect(xml).toContain('name="relayToken"');
    expect(xml).not.toContain(TOKEN);
  });

  for (const [name, signature] of [["no", null], ["a wrong", "L/OH5YylLD5NRKLltdqwSvS0BnU="], ["an empty", ""]] as const) {
    it(`refuses ${name} signature with 403`, async () => {
      const env = makeEnv();
      for (const path of ["/voice", "/voice/ended"]) {
        const res = await call(env, webhook(path, voiceParams(), signature));
        expect(res.status, path).toBe(403);
        expect(await res.text()).not.toContain("ConversationRelay");
      }
      expect(env.CALL_ROOM.objects.size).toBe(0);
    });
  }

  it("refuses a signature made for the Host header rather than PUBLIC_HOST", async () => {
    const forged = twilioSign("https://internal.invalid/voice", voiceParams());
    expect((await call(makeEnv(), webhook("/voice", voiceParams(), forged))).status).toBe(403);
  });
});

describe("the relay socket", () => {
  const sid = voiceParams().CallSid;
  const upgrade = (signature?: string) =>
    new Request(`https://${HOST}/relay/${sid}`, {
      headers: { upgrade: "websocket", connection: "Upgrade", ...(signature === undefined ? {} : { "x-twilio-signature": signature }) },
    });

  it("refuses a missing or wrong signature with 403", async () => {
    for (const sig of [undefined, "", "AAAAAAAAAAAAAAAAAAAAAAAAAAA=", twilioSign(`wss://${HOST}/relay/CAother`)]) {
      expect((await call(makeEnv(), upgrade(sig))).status, String(sig)).toBe(403);
    }
  });

  it("lets either signed form of the URL past the check", async () => {
    for (const scheme of ["wss", "https"]) {
      // Node has no WebSocketPair, so anything other than a 403 means the check was passed.
      const status = await call(makeEnv(), upgrade(twilioSign(`${scheme}://${HOST}/relay/${sid}`)))
        .then((r) => r.status, () => 0);
      expect(status, scheme).not.toBe(403);
    }
  });
});

describe("POST /voice/ended", () => {
  it("apologises once and hangs up when the relay failed, without reconnecting", async () => {
    const params = { ...voiceParams(), CallStatus: "in-progress", SessionStatus: "failed", ErrorCode: "64105" };
    const res = await call(makeEnv(), webhook("/voice/ended", params));
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml.match(/<Say/g)).toHaveLength(1);
    expect(xml).toContain("<Hangup");
    expect(xml).not.toContain("<Connect");
  });
});

const tokenRequest = (ip = "203.0.113.5", origin = `https://${HOST}`) =>
  new Request(`https://${HOST}/api/token`, {
    method: "POST", body: JSON.stringify({ who: "w-1" }),
    headers: { origin, "cf-connecting-ip": ip, "content-type": "application/json" },
  });
const status = async (env: unknown) => (await (await call(env, new Request(`https://${HOST}/api/status`))).json()) as any;

async function closedLine(env: any) {
  const res = await call(env, webhook("/voice", voiceParams()));
  expect(res.status).toBe(200);
  const xml = await res.text();
  expect(xml, "turned away unanswered, so it costs nothing").toMatch(/<Response><Reject reason="(busy|rejected)"\/><\/Response>$/);
  expect(xml).not.toContain("ConversationRelay");
  const tok = await call(env, tokenRequest());
  expect([429, 503]).toContain(tok.status);
  expect(await tok.json()).toHaveProperty("error");
}

describe("budget and limits", () => {
  it("is open with budget left", async () => {
    const env = makeEnv();
    expect(await status(env)).toMatchObject({ open: true, phoneNumber: "+15005550006" });
    const res = await call(env, tokenRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.token.split(".")).toHaveLength(3);
    expect(typeof body.viewKey).toBe("string");
    expect(JSON.stringify(body)).not.toContain("test-secret");
  });

  it("closes the line when the budget is exhausted, before Conversation Relay starts", async () => {
    const env = makeEnv({ BUDGET_USD: "0" });
    await closedLine(env);
    expect(await status(env)).toMatchObject({ open: false, reason: "budget" });
  });

  it("LINE_OPEN=false is the off switch", async () => {
    const env = makeEnv({ LINE_OPEN: "false" });
    await closedLine(env);
    expect((await status(env)).open).toBe(false);
  });

  it("takes two calls at once, not three", async () => {
    const env = makeEnv();
    const answers = [];
    for (let n = 1; n <= 3; n++)
      answers.push(await (await call(env, webhook("/voice", voiceParams(n, `+1500555010${n}`)))).text());
    expect(answers.map((x) => x.includes("ConversationRelay"))).toEqual([true, true, false]);
  });

  it("gives an address five tokens an hour", async () => {
    const env = makeEnv();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await call(env, tokenRequest())).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await call(env, tokenRequest("203.0.113.6"))).status).toBe(200);
  });

  it("does not hand tokens to another origin", async () => {
    const res = await call(makeEnv(), tokenRequest("203.0.113.5", "https://evil.example"));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toMatch(/eyJ/);
  });
});

describe("limits that survive a new token or a replay", () => {
  const web = (n: number, identity: string, who: string) => webhook("/voice", { ...voiceParams(n, `client:${identity}`), who });
  const end = (env: unknown, n: number) => call(env, webhook("/voice/ended", voiceParams(n)));
  const identityOf = async (res: Response) =>
    JSON.parse(Buffer.from(((await res.json()) as any).token.split(".")[1], "base64url").toString()).grants.identity as string;

  it("gives one network one identity, whichever address or token it uses", async () => {
    const env = makeEnv();
    const a = await identityOf(await call(env, tokenRequest("2001:db8:1:2::1")));
    const b = await identityOf(await call(env, tokenRequest("2001:db8:1:2::2")));
    expect(a).toBe(b);
    expect(a).toMatch(/^\w+$/);
    expect(await identityOf(await call(env, tokenRequest("2001:db8:1:3::1")))).not.toBe(a);
  });

  it("stops a network that changes its browser id every time", async () => {
    const env = makeEnv();
    let taken = 0;
    for (let n = 1; n <= 14; n++) {
      const res = await (await call(env, web(n, "web_net", `person-${n}`))).text();
      if (res.includes("ConversationRelay")) taken++;
      await end(env, n);
      await vi.waitFor(() => expect([...ledger(env).keys()].filter((k) => k.startsWith("call:"))).toEqual([]));
    }
    expect(taken).toBe(12);
  });

  it("turns away an old request for a call that is over", async () => {
    const env = makeEnv();
    const first = webhook("/voice", voiceParams());
    expect(await (await call(env, first.clone() as Request)).text()).toContain("ConversationRelay");
    await end(env, 1);
    await vi.waitFor(() => expect(ledger(env).has(`over:${voiceParams().CallSid}`)).toBe(true));
    expect(await (await call(env, first)).text()).toContain("<Reject");
  });

  it("closes for the day once the day's share of the budget is gone", async () => {
    const env = makeEnv({ BUDGET_USD: "1000" });
    await call(env, tokenRequest());
    ledger(env).set(`day:${new Date().toISOString().slice(0, 10)}`, 480);
    expect(await (await call(env, webhook("/voice", voiceParams()))).text()).toContain('<Reject reason="rejected"');
    expect(await status(env)).toMatchObject({ open: false, reason: "limited" });
  });

  const ledger = (env: any): Map<string, unknown> => env.LEDGER.objects.get("ledger").ctx.kv;
});
