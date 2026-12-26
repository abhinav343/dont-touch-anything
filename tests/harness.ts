/// <reference types="node" />
// A fake Conversation Relay: it drives createSession with a fake clock, "speaks" whatever
// the session sends at 13 characters a second, and can cut in the way Twilio does.
import type {
  ActionPlan, Brain, BrainEvent, CallResult, CallSession, Engine, GameState, LineKey,
  LogEvent, Memory, RelayIn, RelayOut, SessionDeps, Turn, WatchEvent,
} from "../src/contracts.ts";
import { createSession } from "../src/voice/session.ts";
import { engine as realEngine } from "../src/game/engine.ts";
import { fallback as realFallback } from "../src/agent/fallback.ts";

export const CHARS_PER_SECOND = 13;
export const PHONE = "+15005550123";
export const START = 1_800_000_000_000;

export const normalise = (s: string) =>
  s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();

/** Lets every pending promise run. */
export const flush = () => new Promise<void>((r) => setImmediate(r));

export class Clock {
  t = START;
  private id = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  later = (ms: number, fn: () => void) => {
    const id = ++this.id;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return () => void this.timers.delete(id);
  };
  clear() { this.timers.clear(); }
  async advanceTo(target: number) {
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
      await flush();
    }
    this.t = target;
    await flush();
  }
}

// ---------------------------------------------------------------- brain

export type BrainInput = Parameters<Brain["respond"]>[0];
export type Script = (i: BrainInput, clock: Clock) => AsyncIterable<BrainEvent>;

export const done: BrainEvent = { type: "done", ms: 300, firstTokenMs: 100 };
export const events = (...list: BrainEvent[]): Script => async function* () { yield* list; };
export const text = (token: string): BrainEvent => ({ type: "text", token });
export const doAction = (control: string): BrainEvent => ({ type: "tool", name: "do_action", control });
export const never: Script = async function* (i) {
  await new Promise<void>((r) => i.signal.addEventListener("abort", () => r(), { once: true }));
};

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4 };

export class FakeBrain implements Brain {
  calls: { heard: string; history: Turn[]; signal: AbortSignal; state: GameState }[] = [];
  queue: Script[] = [];
  private lastControl: string | null = null;
  constructor(private clock: Clock, private openingLine = "It's Wren. Shout stop and I'll stop.") {}
  opening() { return this.openingLine; }
  respond(i: BrainInput): AsyncIterable<BrainEvent> {
    this.calls.push({ heard: i.heard, history: i.history.map((t) => ({ ...t })), signal: i.signal, state: i.state });
    const script = this.queue.shift();
    if (script) return script(i, this.clock);
    const heard = i.heard.toLowerCase();
    let control: string | null = null;
    const wheel = /open the (\w+) wheel/.exec(heard);
    const breaker = /breaker (\d|one|two|three|four)/.exec(heard);
    if (wheel) control = `wheel:${wheel[1]}`;
    else if (breaker) control = `breaker:${NUMBERS[breaker[1]!] ?? breaker[1]}`;
    else if (/yes,? do it/.test(heard)) control = this.lastControl;
    if (control) { this.lastControl = control; return events(doAction(control), done)(i, this.clock); }
    return events(text("Right, I can see the panel."), done)(i, this.clock);
  }
}

// ---------------------------------------------------------------- engine recorder

export class Recorder {
  plans: ActionPlan[] = [];
  settled: { kind: "commit" | "cancel"; plan: ActionPlan; at: number; before: GameState; after: GameState }[] = [];
  impulseCalls: { at: number; why: "tick" | "silence" }[] = [];
  state: GameState;
  engine: Engine;
  constructor(initial: GameState, clock: Clock, base: Engine = realEngine) {
    this.state = initial;
    const keep = <T extends { state: GameState } | null>(r: T): T => { if (r) this.state = r.state; return r; };
    const note = (p: ActionPlan | null) => { if (p) this.plans.push(p); return p; };
    const settle = (kind: "commit" | "cancel", s: GameState, p: ActionPlan, now: number) => {
      const r = keep(base[kind](s, p, now));
      this.settled.push({ kind, plan: p, at: clock.now(), before: s, after: r.state });
      return r;
    };
    this.engine = {
      create: (seed, now) => base.create(seed, now),
      visible: (s) => base.visible(s),
      controls: (s) => base.controls(s),
      plan: (s, c, src) => note(base.plan(s, c, src)),
      impulse: (s, now, why) => {
        this.impulseCalls.push({ at: clock.now(), why });
        return note(base.impulse(s, now, why));
      },
      commit: (s, p, now) => settle("commit", s, p, now),
      cancel: (s, p, now) => settle("cancel", s, p, now),
      tick: (s, now) => keep(base.tick(s, now)),
      finish: (s, e) => keep(base.finish(s, e)),
    };
  }
}

// ---------------------------------------------------------------- the call

export interface CallOptions {
  seed?: number;
  agentSpeaking?: boolean;
  memory?: Memory | null;
  water?: number;
  opening?: string;
  clock?: Clock;
  callSid?: string;
}

export class Call {
  clock: Clock;
  brain: FakeBrain;
  rec: Recorder;
  session: CallSession;
  initial: GameState;
  callSid: string;
  fallbackCalls: { heard: string; at: number }[] = [];
  lineKeys: { key: LineKey; at: number }[] = [];
  sent: { m: RelayOut; at: number }[] = [];
  watched: { e: WatchEvent; at: number }[] = [];
  logs: LogEvent[] = [];
  saves: unknown[] = [];
  ends: { result: CallResult; at: number; stillSpeaking: boolean }[] = [];

  /** Whether the fake Twilio reports agentSpeaking on/off. */
  agentSpeaking: boolean;
  /** Text queued for speech since Wren last fell silent, and how much of it has been heard. */
  queue = "";
  private heardChars = 0;
  private lastFlag = false;
  private cutAt: number | null = null;
  private inbox: RelayIn[] = [];

  constructor(o: CallOptions = {}) {
    this.clock = o.clock ?? new Clock();
    this.callSid = o.callSid ?? "CA00000000000000000000000000000001";
    this.agentSpeaking = o.agentSpeaking ?? true;
    this.brain = new FakeBrain(this.clock, o.opening);
    const state = realEngine.create(o.seed ?? 7, this.clock.now());
    if (o.water !== undefined) state.water = o.water;
    this.initial = state;
    this.rec = new Recorder(state, this.clock);
    const spyFallback: Brain = {
      opening: (s, m) => realFallback.opening(s, m),
      respond: (i) => {
        this.fallbackCalls.push({ heard: i.heard, at: this.clock.now() });
        return realFallback.respond(i);
      },
    };
    const deps: SessionDeps = {
      engine: this.rec.engine,
      brain: this.brain,
      fallback: spyFallback,
      memory: o.memory ?? null,
      line: (key, n) => {
        this.lineKeys.push({ key, at: this.clock.now() });
        return `Line ${key} ${n % 3}.`;
      },
      save: (x) => void this.saves.push(structuredClone(x)),
      onEnd: (result) => void this.ends.push({ result, at: this.clock.now(), stillSpeaking: this.speaking }),
      send: (m) => this.onSend(m),
      watch: (e) => void this.watched.push({ e: structuredClone(e), at: this.clock.now() }),
      log: (e) => void this.logs.push(e),
      now: this.clock.now,
      later: this.clock.later,
    };
    this.session = createSession(this.callSid, state, deps);
  }

  // ---- what Wren is saying

  private onSend(m: RelayOut) {
    this.sent.push({ m, at: this.clock.now() });
    if (m.type !== "text") return;
    const wasIdle = !this.speaking;
    if (this.lastFlag && this.queue && m.token && !/^\s/.test(m.token)) this.queue += " ";
    this.queue += m.token;
    this.lastFlag = m.last;
    if (wasIdle && this.queue && this.agentSpeaking) this.inbox.push({ type: "info", name: "agentSpeaking", value: "on" });
  }
  get speaking() { return this.queue.length > 0; }
  get heard() { return this.queue.slice(0, Math.floor(this.heardChars)); }
  /** Everything Wren was ever sent to say. */
  get said() { return this.sent.map((s) => (s.m.type === "text" ? s.m.token + (s.m.last ? " " : "") : "")).join(""); }
  get endMessages() { return this.sent.filter((s) => s.m.type === "end").length; }

  private silence() { this.queue = ""; this.heardChars = 0; this.cutAt = null; this.lastFlag = false; }

  // ---- time

  private async step(ms: number) {
    await this.clock.advanceTo(this.clock.now() + ms);
    if (this.speaking) {
      this.heardChars = Math.min(this.cutAt ?? this.queue.length, this.heardChars + (ms * CHARS_PER_SECOND) / 1000);
      if (this.cutAt === null && this.lastFlag && this.heardChars >= this.queue.length) {
        this.silence();
        if (this.agentSpeaking) this.inbox.push({ type: "info", name: "agentSpeaking", value: "off" });
      }
    }
    for (const m of this.inbox.splice(0)) this.session.receive(m);
    await flush();
  }
  async run(ms: number) {
    for (let left = ms; left > 0; left -= 50) await this.step(Math.min(50, left));
  }
  async runUntil(what: () => boolean, maxMs = 60_000, label = "condition") {
    for (let waited = 0; !what(); waited += 50) {
      if (waited >= maxMs) throw new Error(`timed out after ${maxMs} ms waiting for ${label}. Said: ${this.said.slice(-400)}`);
      await this.step(50);
    }
  }
  quiet() { return this.runUntil(() => !this.speaking, 60_000, "Wren to stop talking"); }

  // ---- what Twilio sends

  async receive(m: RelayIn) {
    this.session.receive(m);
    await flush();
  }
  async setup(extra: Partial<Extract<RelayIn, { type: "setup" }>> = {}) {
    await this.receive({
      type: "setup", sessionId: "VX0001", callSid: this.callSid, from: PHONE, to: "+15005550006",
      connectionType: "initial", customParameters: {}, ...extra,
    });
  }
  prompt(voicePrompt: string, last = true) {
    return this.receive({ type: "prompt", voicePrompt, lang: "en-GB", last });
  }
  dtmf(digit: string) { return this.receive({ type: "dtmf", digit }); }
  error(description = "Invalid message received, code: 64107") { return this.receive({ type: "error", description }); }
  off() { return this.receive({ type: "info", name: "agentSpeaking", value: "off" }); }

  /** Cut Wren off now. `heard` overrides the text Twilio reports. */
  async interrupt(heard = this.heard) {
    const ms = Math.round((this.heardChars / CHARS_PER_SECOND) * 1000);
    this.silence();
    await this.receive({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: ms });
  }
  /** Run until Wren has said exactly `index` characters of the current speech. */
  private async playTo(index: number) {
    this.cutAt = index;
    await this.runUntil(() => Math.floor(this.heardChars) >= index, 60_000, `character ${index}`);
  }
  async interruptAfterWords(n: number) {
    await this.runUntil(() => this.queue.trim().split(/\s+/).length > n, 30_000, `${n} words queued`);
    const m = new RegExp(`^\\s*(?:\\S+\\s+){${n - 1}}\\S+`).exec(this.queue)!;
    await this.playTo(m[0].length);
    await this.interrupt();
  }
  /** Where `phrase` sits in the current speech, waiting for it to be queued. */
  async locate(phrase: string) {
    await this.runUntil(() => this.queue.includes(phrase), 30_000, `"${phrase}" to be queued`);
    return this.queue.indexOf(phrase);
  }
  async interruptBefore(phrase: string) { await this.playTo(await this.locate(phrase)); await this.interrupt(); }
  async interruptPartWay(phrase: string) {
    await this.playTo((await this.locate(phrase)) + Math.floor(phrase.length / 2));
    await this.interrupt();
  }
  async interruptAfter(phrase: string) {
    await this.playTo((await this.locate(phrase)) + phrase.length);
    await this.interrupt();
  }
  /** The caller speaks: Twilio reports the barge-in first if Wren is talking, then the words. */
  async say(words: string) {
    if (this.speaking) { await this.interrupt(); await this.run(300); }
    await this.prompt(words);
  }
  async drop() { this.silence(); this.session.closed(); await flush(); }

  // ---- what happened

  actions(phase: "reaching" | "done" | "stopped") {
    return this.watched.flatMap((w) => (w.e.type === "action" && w.e.phase === phase ? [w.e.control] : []));
  }
  get pending() { return this.actions("reaching").length > this.actions("done").length + this.actions("stopped").length; }
  get lastPlan() {
    const p = this.rec.plans.at(-1);
    if (!p) throw new Error("no plan has been made");
    return p;
  }
  get state() { return this.rec.state; }
  used(key: LineKey) { return this.lineKeys.filter((l) => l.key === key); }

  /** Say something that should make Wren reach for a control, and wait until they do. */
  async order(words: string) {
    const before = this.actions("reaching").length;
    await this.say(words);
    await this.runUntil(() => this.actions("reaching").length > before, 20_000, `Wren to reach after "${words}"`);
  }
  settle() { return this.runUntil(() => !this.pending, 40_000, "the plan to settle"); }

  /** Every reach ends exactly once, and the engine was told exactly once. */
  settlementProblems(): string[] {
    const out: string[] = [];
    let open: string | null = null;
    for (const { e } of this.watched) {
      if (e.type !== "action") continue;
      if (e.phase === "reaching") {
        if (open) out.push(`reached for ${e.control} while ${open} was pending`);
        open = e.control;
      } else {
        if (open !== e.control) out.push(`${e.phase} for ${e.control} without a pending reach`);
        open = null;
      }
    }
    if (open) out.push(`${open} never settled`);
    const reached = this.actions("reaching").length;
    if (this.rec.settled.length !== reached) out.push(`${reached} reaches but ${this.rec.settled.length} engine settlements`);
    return out;
  }
}

export async function connect(o: CallOptions = {}) {
  const call = new Call(o);
  await call.setup();
  return call;
}

// ---------------------------------------------------------------- the rule cards, from the architecture

export function rightControl(s: GameState): string {
  if (s.room === "wheels") {
    const tagged = s.wheels.findIndex((w) => w.tagged);
    return `wheel:${s.wheels[Math.max(0, tagged - 1)]!.colour}`;
  }
  if (s.room === "breakers") return `breaker:${s.breakers.filter((b) => b.lamp === "amber").length || 4}`;
  throw new Error(`no right control in room ${s.room}`);
}
export function wrongControl(s: GameState): string {
  const right = rightControl(s);
  const all = s.room === "wheels" ? s.wheels.map((w) => `wheel:${w.colour}`) : s.breakers.map((b) => `breaker:${b.n}`);
  return all.find((c) => c !== right)!;
}
export function words(control: string): string {
  const [kind, id] = control.split(":");
  return kind === "wheel" ? `open the ${id} wheel` : `throw breaker ${id}`;
}
