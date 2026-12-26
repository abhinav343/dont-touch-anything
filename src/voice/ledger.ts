import type { CallResult, Env, Memory } from "../contracts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CENTS_PER_MINUTE = 8;
const RESERVED_MINUTES = 6;
const RESERVATION_MS = 8 * MINUTE;            // a little over the longest call, so a crash can't hold a line
const MAX_CALLS_AT_ONCE = 2;
const CENTS_PER_DAY = 500;                    // so one bad day can't use up the whole budget
const TOKENS_PER_HOUR = 5;
const MEMORY_MS = 60 * DAY;

export type Refusal = "closed" | "budget" | "busy" | "limited";
export type LineStatus = { open: true } | { open: false; reason: Refusal };
export type Reservation = { ok: true; memory: Memory | null } | { ok: false; reason: Refusal };

/** Every key here is an HMAC made by the caller of this object. No number or address reaches it. */
export interface Limit { key: string; perDay: number }
export interface ReserveRequest { callSid: string; limits: Limit[]; memoryKey: string | null }
export interface SettleRequest { callSid: string; ms: number; memoryKey: string | null; result: CallResult | null }

interface Reserved { until: number; cents: number }
interface Remembered { memory: Memory; expires: number }

/** One object for the whole line: money, concurrency, limits and what Wren remembers. */
export class Ledger {
  constructor(private ctx: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const route = new URL(request.url).pathname;
    const body: unknown = request.method === "POST" ? await request.json() : null;
    // One at a time, so two calls can't both take the last place.
    return this.ctx.blockConcurrencyWhile(async () => {
      switch (route) {
        case "/status": return Response.json(await this.status());
        case "/token": return Response.json(await this.token(body as { ipKey: string }));
        case "/reserve": return Response.json(await this.reserve(body as ReserveRequest));
        case "/settle": await this.settle(body as SettleRequest); return Response.json({ ok: true });
        default: return new Response("not found", { status: 404 });
      }
    });
  }

  /** Deletes memories, reservations and counters that have run out. */
  async alarm(): Promise<void> {
    const now = Date.now();
    await this.sweepReservations(now);
    for (const [key, saved] of await this.ctx.storage.list<Remembered>({ prefix: "memory:" })) {
      if (saved.expires <= now) await this.ctx.storage.delete(key);
    }
    for (const [prefix, window] of [["calls:", DAY], ["tokens:", HOUR]] as const) {
      for (const [key, times] of await this.ctx.storage.list<number[]>({ prefix })) {
        if (!times.some((t) => t > now - window)) await this.ctx.storage.delete(key);
      }
    }
    for (const [key, at] of await this.ctx.storage.list<number>({ prefix: "over:" })) {
      if (at <= now - DAY) await this.ctx.storage.delete(key);
    }
    for (const key of (await this.ctx.storage.list<number>({ prefix: "day:" })).keys()) {
      if (key !== dayKey(now)) await this.ctx.storage.delete(key);
    }
    await this.ctx.storage.setAlarm(now + DAY);
  }

  private async status(): Promise<LineStatus> {
    if (this.env.LINE_OPEN !== "true") return { open: false, reason: "closed" };
    const budget = budgetCents(this.env.BUDGET_USD);
    if (budget === null) return { open: false, reason: "closed" };
    const active = await this.sweepReservations(Date.now());
    let committed = (await this.ctx.storage.get<number>("spentCents")) ?? 0;
    for (const r of active.values()) committed += r.cents;
    if (committed + RESERVED_MINUTES * CENTS_PER_MINUTE > budget) return { open: false, reason: "budget" };
    let today = (await this.ctx.storage.get<number>(dayKey(Date.now()))) ?? 0;
    for (const r of active.values()) today += r.cents;
    if (today + RESERVED_MINUTES * CENTS_PER_MINUTE > CENTS_PER_DAY) return { open: false, reason: "limited" };
    if (active.size >= MAX_CALLS_AT_ONCE) return { open: false, reason: "busy" };
    return { open: true };
  }

  private async token(o: { ipKey: string }): Promise<{ ok: true } | { ok: false; reason: Refusal }> {
    const line = await this.status();
    if (!line.open) return { ok: false, reason: line.reason };
    if (!(await this.take([[`tokens:${o.ipKey}`, TOKENS_PER_HOUR]], HOUR))) return { ok: false, reason: "limited" };
    return { ok: true };
  }

  private async reserve(o: ReserveRequest): Promise<Reservation> {
    const key = `call:${o.callSid}`;
    // Twilio may ask twice about the same call.
    if (!(await this.ctx.storage.get<Reserved>(key))) {
      // A signed request for a call that is already over can only be an old one sent again.
      if (await this.ctx.storage.get(`over:${o.callSid}`)) return { ok: false, reason: "closed" };
      const line = await this.status();
      if (!line.open) return { ok: false, reason: line.reason };
      if (!(await this.take(o.limits.map((l) => [`calls:${l.key}`, l.perDay]), DAY))) return { ok: false, reason: "limited" };
      const reserved: Reserved = { until: Date.now() + RESERVATION_MS, cents: RESERVED_MINUTES * CENTS_PER_MINUTE };
      await this.ctx.storage.put(key, reserved);
    }
    return { ok: true, memory: o.memoryKey ? await this.recall(o.memoryKey) : null };
  }

  private async settle(o: SettleRequest): Promise<void> {
    const reserved = await this.ctx.storage.get<Reserved>(`call:${o.callSid}`);
    if (reserved) {
      const minutes = Math.max(1, Math.ceil(o.ms / MINUTE));
      await this.spend(minutes * CENTS_PER_MINUTE);
      await this.ctx.storage.delete(`call:${o.callSid}`);
      await this.ctx.storage.put(`over:${o.callSid}`, Date.now());
    }
    if (!o.memoryKey || !o.result) return;
    if (o.result.forget) {
      await this.ctx.storage.delete(`memory:${o.memoryKey}`);
      return;
    }
    if (!reserved) return;                    // already counted
    const before = await this.recall(o.memoryKey);
    const saved: Remembered = {
      memory: { calls: (before?.calls ?? 0) + 1, lastEnding: o.result.ending, lastMistake: o.result.lastMistake },
      expires: Date.now() + MEMORY_MS,
    };
    await this.ctx.storage.put(`memory:${o.memoryKey}`, saved);
  }

  private async recall(memoryKey: string): Promise<Memory | null> {
    const saved = await this.ctx.storage.get<Remembered>(`memory:${memoryKey}`);
    return saved && saved.expires > Date.now() ? saved.memory : null;
  }

  /** Counts one use against every key, or none of them if any has reached its limit. */
  private async take(uses: [key: string, limit: number][], window: number): Promise<boolean> {
    const now = Date.now();
    const next: [string, number[]][] = [];
    for (const [key, limit] of new Map(uses)) {
      const recent = ((await this.ctx.storage.get<number[]>(key)) ?? []).filter((t) => t > now - window);
      if (recent.length >= limit) return false;
      next.push([key, [...recent, now]]);
    }
    for (const [key, times] of next) await this.ctx.storage.put(key, times);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + DAY);
    return true;
  }

  /** A call that never reported its end is charged in full, and its place is given back. */
  private async sweepReservations(now: number): Promise<Map<string, Reserved>> {
    const active = new Map<string, Reserved>();
    for (const [key, r] of await this.ctx.storage.list<Reserved>({ prefix: "call:" })) {
      if (r.until > now) {
        active.set(key, r);
        continue;
      }
      await this.spend(r.cents);
      await this.ctx.storage.delete(key);
      await this.ctx.storage.put(`over:${key.slice("call:".length)}`, now);
    }
    return active;
  }

  private async spend(cents: number): Promise<void> {
    for (const key of ["spentCents", dayKey(Date.now())]) {
      await this.ctx.storage.put(key, ((await this.ctx.storage.get<number>(key)) ?? 0) + cents);
    }
  }
}

const dayKey = (now: number) => `day:${new Date(now).toISOString().slice(0, 10)}`;

/** Null when the setting isn't a plain number, which keeps the line closed. */
function budgetCents(usd: string): number | null {
  return /^\d+(\.\d+)?$/.test((usd ?? "").trim()) ? Math.floor(Number(usd) * 100) : null;
}

/** Posts to the single Ledger object. */
export async function askLedger<T>(env: Env, route: string, body: unknown = {}): Promise<T> {
  const stub = env.LEDGER.get(env.LEDGER.idFromName("ledger"));
  const res = await stub.fetch(`https://ledger${route}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`ledger answered ${res.status}`);
  return res.json() as Promise<T>;
}
