// ARCHITECTURE.md section 8 repeats these types. Change both together.

export type ControlId = string;               // "wheel:blue", "breaker:3", "button:red"
export type Room = "wheels" | "breakers" | "handsoff" | "done";
export type Ending = "saved" | "carpark" | "timeout" | "abandoned";

export interface GameState {
  seed: number; room: Room; water: number; startedAt: number; lastTickAt: number;
  roomSince: number;                                       // when this room began
  wheels: { colour: string; tagged: boolean }[];           // left to right
  breakers: { n: number; lamp: "green" | "amber" }[];
  handsOffSince: number | null; impulsesUsed: number;
  settled: number;                                         // actions finished or stopped so far; varies the wording
  mistakes: ControlId[]; ending: Ending | null;
}

export interface ActionPlan {
  id: string; control: ControlId; source: "caller" | "impulse";
  leadIn: string; commitPhrase: string;
}
export interface Settled { state: GameState; line: string }  // line = what Wren says next

export interface Engine {
  create(seed: number, now: number): GameState;
  visible(s: GameState): string;                           // never includes the answer
  controls(s: GameState): { id: ControlId; label: string }[];
  plan(s: GameState, control: ControlId, source: ActionPlan["source"]): ActionPlan | null;
  // the next impulse if one is due now; "silence" means the caller has gone quiet, so bring it forward
  impulse(s: GameState, now: number, why: "tick" | "silence"): ActionPlan | null;
  commit(s: GameState, p: ActionPlan, now: number): Settled;
  cancel(s: GameState, p: ActionPlan, now: number): Settled;
  tick(s: GameState, now: number): Settled | null;         // line only if worth saying
  finish(s: GameState, ending: Ending): Settled;
}

export interface Memory { calls: number; lastEnding: Ending | null; lastMistake: ControlId | null }
export interface Turn { who: "caller" | "wren"; text: string }

export type BrainEvent =
  | { type: "text"; token: string }
  | { type: "tool"; name: "do_action"; control: ControlId }
  | { type: "tool"; name: "hold_still" | "end_call" | "forget_me" }
  | { type: "done"; ms: number; firstTokenMs: number | null }
  | { type: "failed"; reason: string };

export interface Brain {
  opening(s: GameState, m: Memory | null): string;
  respond(i: { callSid: string; heard: string; state: GameState; history: Turn[];
               memory: Memory | null; signal: AbortSignal }): AsyncIterable<BrainEvent>;
}

export type RelayIn =
  | { type: "setup"; sessionId: string; callSid: string; from: string; to: string;
      connectionType?: "initial" | "reconnect"; reconnectAttempt?: number;
      customParameters?: Record<string, string> }
  | { type: "prompt"; voicePrompt: string; lang?: string; last: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt: string; durationUntilInterruptMs: number }
  | { type: "dtmf"; digit: string }
  | { type: "info"; name: string; value: unknown }
  | { type: "error"; description: string };

export type RelayOut =
  | { type: "text"; token: string; last: boolean; interruptible?: boolean; preemptible?: boolean }
  | { type: "end"; handoffData?: string };

export type LineKey =
  | "stillThere" | "goodbye" | "cutOut" | "filler" | "holding" | "nothingToRepeat"
  | "forgotten" | "relayTrouble" | "hurryUp" | "stillSitting" | "tooLate" | "shoutStop"
  | "toSpare" | "closest";
// n varies the wording. For toSpare and closest it is the number of words left, and "" means not worth a mention.
export type PickLine = (key: LineKey, n: number) => string;

export interface CallResult { ending: Ending; lastMistake: ControlId | null; forget: boolean }

export interface SessionDeps {
  engine: Engine; brain: Brain; fallback: Brain; memory: Memory | null; line: PickLine;
  save(snapshot: unknown): void;                                // after every settled event
  onEnd(r: CallResult): void;                                   // exactly once per call
  send(m: RelayOut): void; watch(e: WatchEvent): void; log(e: LogEvent): void;
  now(): number; later(ms: number, fn: () => void): () => void;   // returns cancel
}
export interface CallSession {
  receive(m: RelayIn): void; closed(): void;
  snapshot(): unknown; restore(x: unknown): void;
}

export type WatchEvent =
  | { type: "line"; who: "caller" | "wren"; text: string; cut?: boolean }
  | { type: "state"; room: Room; water: number }
  | { type: "action"; control: ControlId; phase: "reaching" | "done" | "stopped" }
  | { type: "ended"; ending: Ending };

export interface LogEvent {
  at: number; callSid: string;
  ev: "setup" | "heard" | "first_token" | "interrupt" | "settled" | "fallback" | "error" | "ended";
  ms?: number; detail?: string;               // no phone numbers, no tokens
}

export interface AiLike { run(model: string, input: unknown, options?: unknown): Promise<unknown> }

export interface Env {
  AI: AiLike; ASSETS: Fetcher;
  CALL_ROOM: DurableObjectNamespace; LEDGER: DurableObjectNamespace;
  TWILIO_ACCOUNT_SID: string; TWILIO_AUTH_TOKEN: string;
  TWILIO_API_KEY_SID: string; TWILIO_API_KEY_SECRET: string;
  TWILIO_TWIML_APP_SID: string; TWILIO_PHONE_NUMBER: string;
  PUBLIC_HOST: string; APP_SECRET: string; TTS_VOICE: string; MODEL: string;
  BUDGET_USD: string; LINE_OPEN: string;
}
