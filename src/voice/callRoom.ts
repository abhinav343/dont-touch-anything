import { createBrain } from "../agent/brain";
import { fallback } from "../agent/fallback";
import { pickLine } from "../agent/lines";
import { writeLog } from "../agent/log";
import type { CallResult, CallSession, Env, Memory, RelayOut, WatchEvent } from "../contracts";
import { engine } from "../game/engine";
import { askLedger, type SettleRequest } from "./ledger";
import { parseRelay, relayText } from "./relay";
import { createSession } from "./session";
import { sameText } from "./signature";
import { hmacHex } from "./token";

const KEEP_MS = 24 * 60 * 60_000;
const LONGEST_CALL_MS = 8 * 60_000;           // after this a call with no ending is closed by the alarm
const CONNECT_WAIT_MS = 45_000;                // a call that never reaches Wren gives its place back after this
const SETUP_WAIT_MS = 5_000;
const LINGER_MS = 10_000;                     // sockets close this long after the end
const MAX_WATCHERS = 5;
const MAX_TRANSCRIPT = 500;

/** What /voice tells the room before the relay connects. */
export interface StartRequest { callSid: string; viewKey: string | null; memoryKey: string | null; memory: Memory | null }

interface Meta extends StartRequest { seed: number; startedAt: number; endedAt: number | null }

/** One object per CallSid: Twilio's socket, the people watching, and everything saved about the call. */
export class CallRoom {
  private meta: Meta | null = null;
  private snapshot: unknown = null;
  private transcript: WatchEvent[] = [];
  private loaded = false;
  private session: CallSession | null = null;
  private relay: WebSocket | null = null;
  private watchers = new Set<WebSocket>();

  constructor(private ctx: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    await this.load();
    switch (url.pathname) {
      case "/start": return this.start(await request.json<StartRequest>());
      case "/ended": return this.hungUp();
      case "/relay": return this.openRelay(request);
      case "/watch": return this.openWatch(request, url.searchParams.get("t") ?? "");
      default: return new Response("not found", { status: 404 });
    }
  }

  async alarm(): Promise<void> {
    await this.load();
    if (this.meta && this.meta.endedAt === null) {
      this.endNow();
      return;
    }
    await this.erase();
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const [meta, snapshot, transcript] = await Promise.all([
      this.ctx.storage.get<Meta>("meta"),
      this.ctx.storage.get("snapshot"),
      this.ctx.storage.get<WatchEvent[]>("transcript"),
    ]);
    if (this.loaded) return;
    this.meta = meta ?? null;
    this.snapshot = snapshot ?? null;
    this.transcript = transcript ?? [];
    this.loaded = true;
  }

  private async erase(): Promise<void> {
    this.meta = null;
    this.snapshot = null;
    this.transcript = [];
    this.session = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private async start(o: StartRequest): Promise<Response> {
    if (!this.meta) {
      this.meta = {
        callSid: o.callSid, viewKey: o.viewKey, memoryKey: o.memoryKey, memory: o.memory,
        seed: crypto.getRandomValues(new Uint32Array(1))[0]!, startedAt: Date.now(), endedAt: null,
      };
      await this.ctx.storage.put("meta", this.meta);
      await this.ctx.storage.setAlarm(Date.now() + CONNECT_WAIT_MS);
    }
    return Response.json({ ok: true });
  }

  // Twilio's socket. The Worker has already checked the signature on the upgrade.

  private async openRelay(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("websocket only", { status: 426 });
    const meta = this.meta;
    if (!meta || meta.endedAt !== null) return new Response("no such call", { status: 404 });
    const expected = await hmacHex(this.env.APP_SECRET, meta.callSid);

    const { 0: client, 1: socket } = new WebSocketPair();
    socket.accept();
    // The relay token only arrives inside the setup message, so nothing counts until that has been checked.
    let trusted = false;
    const impatient = setTimeout(() => close(socket, 1008, "no setup"), SETUP_WAIT_MS);

    socket.addEventListener("message", (event) => {
      const m = typeof event.data === "string" ? parseRelay(event.data) : null;
      if (!trusted) {
        clearTimeout(impatient);
        if (m?.type !== "setup" || m.callSid !== meta.callSid || !sameText(m.customParameters?.relayToken ?? "", expected)) {
          close(socket, 1008, "not allowed");
          return;
        }
        trusted = true;
        this.adopt(socket);
      }
      if (this.relay !== socket) return;
      if (m) this.session?.receive(m);
      else writeLog({ at: Date.now(), callSid: meta.callSid, ev: "error", detail: "unreadable relay message" });
    });
    const gone = () => {
      clearTimeout(impatient);
      if (this.relay !== socket) return;
      this.relay = null;
      this.session?.closed();
    };
    socket.addEventListener("close", () => { close(socket, 1000, "bye"); gone(); });
    socket.addEventListener("error", gone);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Makes this the call's socket. A reconnect can arrive before the old socket is known to be dead. */
  private adopt(socket: WebSocket): void {
    const old = this.relay;
    this.relay = socket;
    if (old) close(old, 1000, "replaced");
    if (this.meta && !this.session) this.keep(this.ctx.storage.setAlarm(this.meta.startedAt + LONGEST_CALL_MS));
    this.session ??= this.makeSession();
  }

  private makeSession(): CallSession {
    const meta = this.meta!;
    const session = createSession(meta.callSid, engine.create(meta.seed, Date.now()), {
      engine, fallback, line: pickLine, memory: meta.memory,
      brain: createBrain({ ai: this.env.AI, model: this.env.MODEL }),
      save: (snapshot) => {
        this.snapshot = snapshot;
        this.keep(this.ctx.storage.put({ snapshot, transcript: this.transcript }));
      },
      onEnd: (result) => this.finished(result),
      send: (m) => this.send(m),
      watch: (e) => this.show(e),
      log: writeLog,
      now: () => Date.now(),
      later: (ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
    });
    if (this.snapshot) session.restore(this.snapshot);
    return session;
  }

  private send(m: RelayOut): void {
    const text = relayText(m);
    if (!text || !this.relay) return;
    try { this.relay.send(text); } catch { /* the close event that follows deals with it */ }
  }

  // The end of a call

  private hungUp(): Response {
    this.endNow();
    return Response.json({ ok: true });
  }

  private endNow(): void {
    const meta = this.meta;
    if (!meta || meta.endedAt !== null) return;
    this.relay = null;
    if (!this.session && !this.snapshot) return this.finished(null);        // never got as far as Wren
    this.session ??= this.makeSession();
    this.session.closed();
    if (meta.endedAt === null) this.session.closed();                       // no reconnect is coming
    if (meta.endedAt === null) this.finished(null);
  }

  private finished(result: CallResult | null): void {
    const meta = this.meta;
    if (!meta || meta.endedAt !== null) return;
    meta.endedAt = Date.now();
    const settle: SettleRequest = {
      callSid: meta.callSid, ms: meta.endedAt - meta.startedAt, memoryKey: meta.memoryKey, result,
    };
    this.keep(askLedger(this.env, "/settle", settle));
    if (result?.forget) {
      this.keep(this.erase());
    } else {
      this.keep(this.ctx.storage.put({ meta, transcript: this.transcript }));
      this.keep(this.ctx.storage.setAlarm(meta.endedAt + KEEP_MS));
    }
    const relay = this.relay;
    setTimeout(() => {
      if (relay) close(relay, 1000, "call over");
      for (const w of this.watchers) close(w, 1000, "call over");
      this.watchers.clear();
    }, LINGER_MS);
  }

  private keep(work: Promise<unknown>): void {
    this.ctx.waitUntil(work.catch((error: unknown) => {
      const why = error instanceof Error ? error.message : "unknown";
      writeLog({ at: Date.now(), callSid: this.meta?.callSid ?? "", ev: "error", detail: `saving: ${why}`.slice(0, 200) });
    }));
  }

  // People watching the transcript

  private openWatch(request: Request, given: string): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("websocket only", { status: 426 });
    const key = this.meta?.viewKey;
    if (!key || !sameText(key, given)) return new Response("not allowed", { status: 403 });
    if (this.watchers.size >= MAX_WATCHERS) return new Response("too many watchers", { status: 429 });

    const { 0: client, 1: socket } = new WebSocketPair();
    socket.accept();
    for (const e of this.transcript) socket.send(JSON.stringify(e));
    if (this.meta?.endedAt != null) {
      close(socket, 1000, "call over");
    } else {
      this.watchers.add(socket);
      socket.addEventListener("close", () => { this.watchers.delete(socket); close(socket, 1000, "bye"); });
      socket.addEventListener("error", () => this.watchers.delete(socket));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private show(e: WatchEvent): void {
    this.transcript.push(e);
    if (this.transcript.length > MAX_TRANSCRIPT) this.transcript.shift();
    const text = JSON.stringify(e);
    for (const w of this.watchers) {
      try { w.send(text); } catch { this.watchers.delete(w); }
    }
  }
}

function close(socket: WebSocket, code: number, reason: string): void {
  try { socket.close(code, reason); } catch { /* already closed */ }
}
