import type {
  ActionPlan, Brain, BrainEvent, CallResult, CallSession, Ending, GameState, LineKey, LogEvent,
  RelayIn, Room, SessionDeps, Settled, Turn,
} from "../contracts";

const CHARS_PER_SECOND = 13;
const SETTLE_GRACE_MS = 1_500;      // added to the estimate before we assume a plan was heard
const OFF_GRACE_MS = 600;            // "stopped speaking" can arrive just ahead of the interrupt that caused it
const SLOW_VOICE = 1.6;             // how far past the estimate we trust "still speaking"
const THINKING_MS = 3_000;          // quiet the caller always gets before Wren reaches for something
const TICK_MS = 1_000;
const FILLER_MS = 2_500;
const MODEL_GIVE_UP_MS = 6_000;
const STILL_THERE_MS = 8_000;
const NERVOUS_MS = 16_000;
const GOODBYE_MS = 40_000;
const HURRY_MS = 5 * 60_000;
const PUSH_ENDING_MS = 5 * 60_000 + 30_000;
const HARD_END_MS = 6 * 60_000;
const AWAIT_WORDS_MS = 3_000;       // after an interrupt, leave room for the prompt that follows it
const HOLD_LINE_MS = 1_500;         // how long the line after a stopped action waits for that prompt
const OVERDUE_MS = 4_000;           // in the last room, how late a reach can get before it stops waiting for quiet
const BREATHER_MS = 8_000;          // and how long after the last action, unless the caller goes quiet first
const GAP_MS = 300;
const LATE_MS = 4_000;              // a stop this soon after an action was aimed at it
const LONGEST_SPEECH_MS = 15_000;   // if "caller stopped speaking" never arrives, stop waiting for it
const AFTER_SPEECH_MS = 700;        // room for the words to arrive once the caller has stopped speaking
const DUPLICATE_MS = 1_000;
const RECONNECT_GRACE_MS = 15_000;  // Twilio gives up on a dropped socket after about eleven seconds
const MAX_HISTORY = 40;

/** Something sent to be spoken that we don't yet believe the caller has finished hearing. */
interface Speech {
  text: string;
  kind: "talk" | "plan" | "last";
  sentAt: number;
  startsAt: number;                 // estimated, since earlier speech may still be playing
  open: boolean;                    // more tokens are still coming
  sawOn: boolean;
  record: string | null;            // what to repeat for the star key; null for actions
  result: boolean;                  // says how an action turned out, so it must not get lost
}

interface ActiveTurn {
  id: number;
  abort: AbortController;
  speech: Speech | null;
  held: string | null;              // newest token after the first, kept back so the last can carry last:true
}

interface Snapshot {
  v: 1;
  state: GameState;
  history: Turn[];
  pending: ActionPlan | null;
  startedAt: number;
  opened: boolean;
  ended: boolean;
  closing: string | null;
  lastSaid: string | null;
  owed: string | null;
  modelFailures: number;
  relayErrors: number;
  forget: boolean;
  taught: boolean;
  closest: number | null;
  used: Partial<Record<LineKey, number>>;
}

export function createSession(callSid: string, state: GameState, deps: SessionDeps): CallSession {
  return new Session(callSid, state, deps);
}

class Session implements CallSession {
  private history: Turn[] = [];
  private pending: ActionPlan | null = null;
  private pendingSince = 0;
  private startedAt = 0;
  private opened = false;
  private running = false;
  private ended = false;
  private closing: string | null = null;      // the ending line, once the story is over
  private forget = false;

  private speech: Speech[] = [];
  private roomFresh = true;                   // the room hasn't been fully described yet
  private agentOn = false;
  private everOn = false;
  private lastSaid: string | null = null;

  private turn: ActiveTurn | null = null;
  private turnId = 0;
  private modelFailures = 0;
  private relayErrors = 0;

  private owed: string | null = null;         // a line that waits for a quiet moment
  private owedResult: string | null = null;   // how an action turned out, if the caller talked over it
  private taught = false;                     // the caller has heard that shouting stop works
  private closest: number | null = null;      // fewest words left when a stop landed
  private late: { line: string; at: number; cut: boolean } | null = null;    // the last action that did happen
  private clientUntil = -Infinity;            // the caller is speaking, as far as we know, until then
  private afterCut: string | null = null;     // the line that follows a cut-off action
  private afterCutDone = false;               // that action happened, so its line has news in it
  private settledAt = -Infinity;
  private lastRoom: Room = "wheels";          // the room the last action was tried in
  private stopSaidAt = -Infinity;
  private lastCancelled: ActionPlan | null = null;
  private deferred: string | null = null;     // a prompt that arrived while an action was being spoken
  private lastPrompt = { text: "", at: -Infinity };
  private awaitWordsUntil = -Infinity;

  private quietSince = 0;
  private quietStage = 0;
  private shown = "";
  private used: Partial<Record<LineKey, number>> = {};
  private infoSeen: Record<string, number> = {};
  private timers = new Map<string, () => void>();

  constructor(private callSid: string, private state: GameState, private deps: SessionDeps) {}

  // Messages from Twilio

  receive(m: RelayIn): void {
    if (this.ended) return;
    if (m.type === "setup") return this.onSetup(m.connectionType === "reconnect");
    if (!this.running) return;
    switch (m.type) {
      case "prompt": return this.onPrompt(m.voicePrompt, m.last);
      case "interrupt": return this.onInterrupt(m.utteranceUntilInterrupt, m.durationUntilInterruptMs);
      case "dtmf": return this.onKey(m.digit);
      case "info": return this.onInfo(m.name, m.value);
      case "error": return this.onRelayError(m.description);
    }
  }

  /**
   * The socket has gone. That may be a hang-up or a drop, so an action in progress is cancelled now, but the
   * call ends only if no reconnect follows. A second call while disconnected means the caller really has left.
   */
  closed(): void {
    if (this.ended) return;
    const wasRunning = this.running;
    this.running = false;
    this.clearTimers();
    this.stopTurn(false);
    this.speech = [];
    this.afterCut = this.dropPending() ?? this.afterCut;
    if (wasRunning && this.closing === null) {
      this.save();
      this.timer("grace", RECONNECT_GRACE_MS, () => this.abandon());
      return;
    }
    this.abandon();
  }

  private abandon(): void {
    this.dropPending();
    if (!this.state.ending) this.state = this.deps.engine.finish(this.state, "abandoned").state;
    this.finalise(false);
  }

  private onSetup(reconnect: boolean): void {
    if (this.running && !reconnect) return;                  // a duplicate
    const first = !this.opened;
    this.log("setup", { detail: first ? "initial" : "reconnect" });
    if (first) {
      this.opened = true;
      this.startedAt = this.deps.now();
    }
    this.clearTimers();
    this.running = true;
    this.agentOn = false;
    this.clientUntil = -Infinity;
    const age = this.deps.now() - this.startedAt;
    this.timer("hardEnd", HARD_END_MS - age, () => this.hardEnd());

    let sorry = "";
    if (!first) {
      this.stopTurn(false);
      this.speech = [];
      this.deferred = null;
      sorry = this.next("cutOut");
      const stopped = this.dropPending() ?? this.afterCut;
      this.afterCut = null;
      this.owedResult = null;
      if (this.closing === null) sorry += ` ${stopped ? `${stopped} ` : ""}${this.deps.engine.visible(this.state)}`;
    }
    this.showState();
    if (this.closing !== null) return this.conclude(this.closing);
    if (this.state.ending) return this.conclude(this.deps.engine.finish(this.state, this.state.ending).line);

    this.timer("hurry", HURRY_MS - age, () => { this.owed = this.next("hurryUp"); this.whenIdle(); });
    this.timer("push", PUSH_ENDING_MS - age, () => this.finishStory("timeout"));
    this.timer("tick", TICK_MS, () => this.tick());
    this.callerActive();
    const line = first ? this.opening() : sorry;
    if (first) this.taught = !/\bstop\b/i.test(line);        // someone who has rung before already knows
    this.say(line);
    this.save();
  }

  private opening(): string {
    try {
      return this.deps.brain.opening(this.state, this.deps.memory);
    } catch {
      return this.deps.fallback.opening(this.state, this.deps.memory);
    }
  }

  private onPrompt(raw: string, last: boolean): void {
    if (this.closing !== null) return;
    const text = raw.trim();
    if (!last || !text) return this.callerActive();
    const now = this.deps.now();
    if (text === this.lastPrompt.text && now - this.lastPrompt.at < DUPLICATE_MS) return;
    this.lastPrompt = { text, at: now };
    this.awaitWordsUntil = this.clientUntil = -Infinity;
    this.callerActive();
    this.log("heard", { detail: `${text.split(/\s+/).length} words` });

    if (this.pending) {
      // No interrupt came, so Wren is still talking. Only a stop can't wait for the end of the line.
      if (isStop(text)) {
        if (redirect(text) || asksSomething(text) || namesControl(text)) this.defer(text);
        else this.recordCaller(text);
        this.stop();
      } else if (isAgreement(text)) this.recordCaller(text);
      else this.defer(text);
      return;
    }
    this.stopTurn(true);
    this.assumeHeard();
    this.recordCaller(text);
    this.answer(text);
  }

  /** Shown on the page now, but filed after the line it was waiting for, so the model reads them in order. */
  private defer(text: string): void {
    this.fileDeferred();
    this.deps.watch({ type: "line", who: "caller", text });
    this.deferred = text;
  }

  private fileDeferred(): string | null {
    const text = this.deferred;
    this.deferred = null;
    if (text) this.remember("caller", text);
    return text;
  }

  private answer(text: string): void {
    const cancelled = this.lastCancelled;
    this.lastCancelled = null;

    if (isStop(text) && !asksSomething(text)) {
      const instead = redirect(text) ?? (namesControl(text) ? text : null);
      if (!instead) return this.stop();
      const { room } = this.state;
      if (this.tooLate()) {
        // They were correcting an order that has already gone through. Only try again if the panel is the same.
        if (this.lastRoom !== room) return;
      } else {
        this.cancel("afterCut");                    // onBrain says it if the answer turns out to be only a stop
      }
      return this.runTurn(instead, this.deps.fallback);
    }
    if (isAgreement(text)) {
      // In the last room "okay" agrees with the card, so it can't start the button off again.
      const meant = cancelled?.control !== "button:red" || presses(text);
      if (cancelled && meant && this.restart(cancelled)) return;
      if (this.afterCut) return this.sayAfterCut();
    }
    this.sayAfterCut();
    this.runTurn(text, this.modelFailures < 2 ? this.deps.brain : this.deps.fallback);
  }

  /** Hands off, decided here with no model call. */
  private stop(): void {
    this.stopTurn(true);
    this.lastCancelled = null;
    if (this.pending) return this.settle(this.estimatedHeard(), "now", true);
    if (this.tooLate()) return;
    if (this.afterCut) return this.sayAfterCut();
    if (this.deps.now() - this.stopSaidAt < AWAIT_WORDS_MS) return;   // the "stopped" line already answers it
    this.say(this.next("holding"));
  }

  /** A stop aimed at something that has only just happened: say so, then finish saying what it did. */
  private tooLate(): boolean {
    const late = this.late;
    this.late = null;
    if (!late || this.deps.now() - late.at > LATE_MS) return false;
    this.afterCut = this.owedResult = null;
    this.cancel("afterCut");
    this.stopSaidAt = this.deps.now();
    this.say(late.cut ? `${this.next("tooLate")} ${late.line}` : this.next("tooLate"), "talk", late.cut);
    return true;
  }

  /** "Yes, do it" over the lead-in: the interrupt cancelled the action, so begin it again. */
  private restart(old: ActionPlan): boolean {
    const plan = this.deps.engine.plan(this.state, old.control, "caller");
    if (!plan) return false;
    const label = this.deps.engine.controls(this.state).find((c) => c.id === old.control)?.label ?? "that one";
    this.afterCut = null;
    this.startPlan({ ...plan, leadIn: `Right, going again. ${label[0]!.toUpperCase()}${label.slice(1)}... ` });
    return true;
  }

  private onInterrupt(heard: string, ms: number): void {
    this.log("interrupt", { ms, detail: `${heard.length} chars heard` });
    if (this.closing !== null) {
      // The caller cut off something before the ending line, which Twilio then drops too.
      if (this.speech[0] && this.speech[0].kind !== "last") {
        this.speech = [];
        this.speakEnding(this.closing);
      }
      return;
    }
    this.callerActive();
    this.awaitWordsUntil = this.deps.now() + AWAIT_WORDS_MS;
    this.stopSaidAt = -Infinity;
    this.stopTurn(false);
    const plan = this.pending;
    const done = plan !== null && phraseHeard(heard, plan);
    const result = this.speech.find((s) => s.result);
    this.recordCut(heard, done);
    this.fileDeferred();
    this.roomDescribed();
    if (!this.taught) {
      this.taught = true;
      if (!/\bstop\b/i.test(heard)) this.owed = this.next("shoutStop");
    }
    if (this.late) this.late.cut = true;
    // Talking over the first words of a result would lose it, so it comes round again when there's room.
    if (result && !plain(heard).includes(plain(result.text).split(" ").slice(0, 6).join(" "))) this.owedResult = result.text;
    if (plan) this.settle(done, "afterCaller", false, done ? null : wordsToSpare(heard, plan));
    else this.save();
  }

  private onKey(digit: string): void {
    if (this.closing !== null) return;
    this.callerActive();
    this.awaitWordsUntil = -Infinity;
    if (digit === "#") return this.stop();
    if (digit === "0") {
      this.stopTurn(true);
      return this.finishStory("abandoned");
    }
    if (digit === "*" && !this.pending) {
      this.stopTurn(true);
      this.assumeHeard();
      if (this.afterCut) return this.sayAfterCut();
      this.say(this.lastSaid ?? this.next("nothingToRepeat"));
    }
  }

  private onInfo(name: string, value: unknown): void {
    // These shapes aren't documented, so log a few of each to learn them from a live call.
    const seen = this.infoSeen[name] = (this.infoSeen[name] ?? 0) + 1;
    const on = asOnOff(value);
    if (seen <= 5) this.log("heard", { detail: `info ${name} ${on === null ? shape(value) : on ? "on" : "off"}`.slice(0, 160) });
    if (name.toLowerCase() === "clientspeaking" && on !== null && this.closing === null) {
      const now = this.deps.now();
      if (on) this.callerActive();
      if (on) this.clientUntil = now + LONGEST_SPEECH_MS;
      else if (now < this.clientUntil) this.clientUntil = now + AFTER_SPEECH_MS;
    }
    if (name.toLowerCase() !== "agentspeaking") return;
    if (on === true) this.agentStarted();
    if (on === false) this.agentStopped();
  }

  private onRelayError(description: string): void {
    this.relayErrors++;
    this.log("error", { detail: scrub(`relay: ${description}`) });
    if (this.relayErrors >= 3) this.finishStory("abandoned", this.next("relayTrouble"));
  }

  // Speaking

  private next(key: LineKey): string {
    const n = this.used[key] ?? 0;
    this.used[key] = n + 1;
    return this.deps.line(key, n);
  }

  private say(text: string, kind: Speech["kind"] = "talk", result = false): void {
    if (!text.trim()) return;
    this.push(text, kind, false).result = result;
    // Whatever is said after an action's words replaces them, so a stopped action can't go on being spoken.
    this.deps.send({
      type: "text", token: text, last: true,
      ...(kind === "last" ? { interruptible: false } : kind === "plan" ? { preemptible: true } : {}),
    });
    this.followSpeech();
  }

  private push(text: string, kind: Speech["kind"], open: boolean): Speech {
    const now = this.deps.now();
    const s: Speech = {
      text, kind, open, sentAt: now, startsAt: now, sawOn: false, record: kind === "plan" ? null : text, result: false,
    };
    this.speech.push(s);
    this.layOut();
    return s;
  }

  private layOut(): void {
    for (let i = 1; i < this.speech.length; i++) {
      const before = this.speech[i - 1]!;
      this.speech[i]!.startsAt = Math.max(this.speech[i]!.sentAt, before.startsAt + duration(before));
    }
  }

  /** Waits out the estimated length of whatever is at the front, in case no event ever says it ended. */
  private followSpeech(): void {
    this.cancel("speech");
    this.layOut();
    const front = this.speech[0];
    if (!front || front.open) return;
    const grace = front.kind === "talk" ? 0 : SETTLE_GRACE_MS;
    this.timer("speech", front.startsAt + duration(front) + grace - this.deps.now(), () => this.frontHeard());
  }

  private frontHeard(): void {
    const front = this.speech[0];
    if (front && (front.kind === "plan" || (front.kind === "talk" && this.speech.length === 1)) && this.agentOn && front.sawOn
      && this.deps.now() < front.startsAt + duration(front) * SLOW_VOICE + SETTLE_GRACE_MS) {
      return this.timer("speech", 250, () => this.frontHeard());     // a slow voice is still on its way there
    }
    const s = this.speech.shift();
    if (!s) return;
    this.recordWren(s.text, false);
    if (s.record) this.lastSaid = s.record;
    this.taught = true;
    if (s.kind === "last") return this.finalise(true);
    this.followSpeech();
    if (s.kind === "plan" && this.pending) return this.settle(true, "now");
    if (!this.speech.length) this.roomDescribed();
    this.save();
    this.wentQuiet();
    // A caller who never stops talking only leaves short gaps, and Wren still has to get a hand in.
    if (this.state.room === "handsoff") this.timer("gap", GAP_MS, () => this.whenIdle());
  }

  private agentStarted(): void {
    this.agentOn = this.everOn = true;
    const front = this.speech[0];
    const late = front ? this.deps.now() - front.startsAt : -1;
    if (front && !front.sawOn && late >= 0 && late < 3_000) {
      front.sawOn = true;
      front.startsAt = this.deps.now();
      this.followSpeech();
    }
  }

  /**
   * An "off" may belong to an earlier utterance, so it only counts for speech that has had at least half
   * its estimated time. If that is ever too strict, the timer in followSpeech still finishes the job.
   */
  private agentStopped(): void {
    const real = this.agentOn || !this.everOn;
    this.agentOn = false;
    if (!real) return;
    const now = this.deps.now();
    for (let left = this.speech.length; left > 0 && !this.ended; left--) {
      const front = this.speech[0];
      if (!front || front.open || now < front.startsAt + duration(front) / 2) break;
      if (front.kind === "plan") return this.timer("speech", OFF_GRACE_MS, () => this.frontHeard());
      const following = this.speech[1];
      if (following) following.sentAt = Math.min(following.sentAt, now);
      this.frontHeard();
      if (following && this.speech[0] === following) {
        following.startsAt = Math.min(following.startsAt, now);
        this.followSpeech();
      }
    }
  }

  /** The caller has replied without interrupting, so they heard everything said so far. */
  private assumeHeard(): void {
    const all = this.speech;
    this.speech = [];
    this.cancel("speech");
    if (all.length) this.taught = true;
    for (const s of all) {
      this.recordWren(s.text, false);
      if (s.record) this.lastSaid = s.record;
    }
    this.roomDescribed();
  }

  /** The clocks in a room start once Wren has finished describing it, so the caller always gets a turn first. */
  private roomDescribed(): void {
    if (!this.roomFresh || this.pending) return;
    this.roomFresh = false;
    const now = this.deps.now();
    this.state = { ...this.state, roomSince: now, handsOffSince: this.state.handsOffSince === null ? null : now };
  }

  // What was said, for the model, the transcript and the star key

  private recordCaller(text: string): void {
    this.remember("caller", text);
    this.deps.watch({ type: "line", who: "caller", text });
  }

  private recordWren(text: string, cut: boolean): void {
    const said = text.trim();
    if (!said) return;
    this.remember("wren", said);
    this.deps.watch(cut ? { type: "line", who: "wren", text: said, cut: true } : { type: "line", who: "wren", text: said });
  }

  private remember(who: Turn["who"], text: string): void {
    this.history.push({ who, text });
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
  }

  /** After an interrupt, keep only what the caller heard of the speech that was playing or queued. */
  private recordCut(heard: string, planDone: boolean): void {
    const all = this.speech;
    this.speech = [];
    this.cancel("speech");
    let rest = heard.trim();
    const last = this.history[this.history.length - 1];

    if (!all.length) {
      // Our estimate ran ahead of the voice: shorten the line already in the history.
      if (last?.who === "wren" && rest && last.text !== rest && plain(last.text).startsWith(plain(rest))) last.text = rest;
      return;
    }
    if (last?.who === "wren" && rest.startsWith(last.text)) rest = rest.slice(last.text.length).trim();
    for (const s of all) {
      if (s.record) this.lastSaid = s.record;
      const whole = s.text.trim();
      const at = rest.indexOf(whole);
      if (at >= 0 || plain(rest).includes(plain(whole)) || (s.kind === "plan" && planDone)) {
        this.recordWren(whole, false);
        rest = at >= 0 ? rest.slice(at + whole.length).trim() : "";
      } else {
        this.recordWren(rest, true);
        break;
      }
    }
  }

  // Actions

  private startPlan(plan: ActionPlan): void {
    this.pending = plan;
    this.pendingSince = this.deps.now();
    this.afterCut = this.owedResult = this.late = null;
    this.cancel("afterCut");
    this.deps.watch({ type: "action", control: plan.control, phase: "reaching" });
    this.say(joined(plan), "plan");
    this.save();
  }

  /** Settles the pending plan. It is cleared first, so nothing that happens later can settle it again. */
  private settle(done: boolean, speak: "now" | "afterCaller", byStop = false, spare: number | null = null): void {
    const plan = this.pending;
    if (!plan) return;
    this.lastRoom = this.state.room;
    const result = this.apply(plan, done);
    if (spare !== null) {
      this.closest = Math.min(spare, this.closest ?? spare);
      result.line = afterFirst(result.line, this.deps.line("toSpare", spare));
    }
    this.save();
    if (this.state.ending) {
      this.fileDeferred();
      return this.conclude(result.line);
    }
    this.late = done ? { line: result.line, at: this.deps.now(), cut: speak === "afterCaller" } : null;

    if (speak === "afterCaller") {
      this.lastCancelled = done ? null : plan;
      this.afterCut = result.line;
      this.afterCutDone = done;
      this.holdLine(HOLD_LINE_MS);
      return;
    }
    // Stopped without an interrupt: the unheard rest of the action must not count as spoken.
    this.speech = this.speech.filter((s) => s.kind !== "plan");
    if (byStop && this.late) {
      this.late.cut = true;
      this.tooLate();
    } else {
      this.say(result.line, "talk", done);
      if (!done) this.stopSaidAt = this.deps.now();
    }
    const deferred = this.fileDeferred();
    if (deferred) this.answer(deferred);
  }

  /** Waits for the caller's words before saying how the action turned out, for as long as they are still talking. */
  private holdLine(ms: number): void {
    this.timer("afterCut", ms, () => {
      if (this.deps.now() < this.clientUntil) return this.holdLine(250);
      this.lastCancelled = null;                    // from here "okay" answers the line, not the action
      this.sayAfterCut();
    });
  }

  private apply(plan: ActionPlan, done: boolean): Settled {
    this.pending = null;
    this.settledAt = this.deps.now();
    const { engine } = this.deps;
    const result = done
      ? engine.commit(this.state, plan, this.deps.now())
      : engine.cancel(this.state, plan, this.deps.now());
    if (result.state.room !== this.state.room) this.roomFresh = true;
    this.state = result.state;
    this.deps.watch({ type: "action", control: plan.control, phase: done ? "done" : "stopped" });
    this.log("settled", { ms: this.deps.now() - this.pendingSince, detail: `${plan.control} ${done ? "done" : "stopped"}` });
    this.showState();
    return result;
  }

  private dropPending(): string | null {
    return this.pending ? this.apply(this.pending, false).line : null;
  }

  private sayAfterCut(): void {
    const line = this.afterCut;
    this.afterCut = null;
    this.cancel("afterCut");
    if (!line) return;
    this.stopSaidAt = this.deps.now();
    this.say(line, "talk", this.afterCutDone);
  }

  /** With no interrupt to go by, judge from the clock whether the commit phrase has been spoken. */
  private estimatedHeard(): boolean {
    const s = this.speech.find((x) => x.kind === "plan");
    if (s?.sawOn && !this.agentOn) return true;     // Wren had already finished saying it
    return !s || this.deps.now() >= s.startsAt + duration(s);
  }

  // Model turns

  private runTurn(heard: string, brain: Brain): void {
    this.stopTurn(true);
    const turn: ActiveTurn = { id: ++this.turnId, abort: new AbortController(), speech: null, held: null };
    this.turn = turn;
    if (brain !== this.deps.fallback) {
      this.timer("filler", FILLER_MS, () => this.say(this.next("filler")));
    }
    this.timer("giveUp", MODEL_GIVE_UP_MS, () => this.turnFailed(turn, heard, brain, "no answer in time"));
    void this.listen(turn, heard, brain);
  }

  private async listen(turn: ActiveTurn, heard: string, brain: Brain): Promise<void> {
    const startedAt = this.deps.now();
    try {
      const events = brain.respond({
        callSid: this.callSid, heard, state: this.state, memory: this.deps.memory, signal: turn.abort.signal,
        history: this.before(),
      });
      for await (const e of events) {
        if (this.turn !== turn) return;
        if (e.type === "text" && !turn.speech) this.log("first_token", { ms: this.deps.now() - startedAt });
        if (this.onBrain(turn, heard, brain, e)) return;
      }
      if (this.turn === turn) this.turnDone(turn, heard, brain);
    } catch (error) {
      this.turnFailed(turn, heard, brain, error instanceof Error ? error.message : "model error");
    }
  }

  /** The history without the caller's newest line, which the brain is given separately. */
  private before(): Turn[] {
    const all = this.history.slice();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i]!.who === "caller") {
        all.splice(i, 1);
        break;
      }
    }
    return all;
  }

  /** Handles one event. True means the turn is finished and the rest can be ignored. */
  private onBrain(turn: ActiveTurn, heard: string, brain: Brain, e: BrainEvent): boolean {
    if (e.type === "text") {
      if (!e.token) return false;
      this.cancel("filler");
      this.timer("giveUp", MODEL_GIVE_UP_MS, () => this.turnFailed(turn, heard, brain, "stopped half way"));
      if (!turn.speech) {
        this.sayAfterCut();
        turn.speech = this.push("", "talk", true);
        this.stream(e.token, false);                // the first words go at once; only later ones are held back
      } else {
        if (turn.held !== null) this.stream(turn.held, false);
        turn.held = e.token;
      }
      turn.speech.text += e.token;
      return false;
    }
    if (e.type === "failed") {
      this.turnFailed(turn, heard, brain, e.reason);
      return true;
    }
    if (e.type === "done") {
      this.turnDone(turn, heard, brain);
      return true;
    }
    const spoke = turn.speech !== null;
    this.stopTurn(true);
    switch (e.name) {
      case "do_action": {
        // The model can be too keen. Only an order that names the act can press the button.
        if (e.control === "button:red" && !presses(heard)) {
          this.stop();
          break;
        }
        const plan = this.deps.engine.plan(this.state, e.control, "caller");
        if (plan) this.startPlan(plan);
        else this.say(this.whichOne());
        break;
      }
      case "hold_still":
        if (!spoke) this.stop();
        break;
      case "end_call":
        this.finishStory("abandoned");
        break;
      case "forget_me":
        this.forget = true;
        this.say(this.next("forgotten"));
        this.save();
        break;
    }
    return true;
  }

  private turnDone(turn: ActiveTurn, heard: string, brain: Brain): void {
    if (!turn.speech?.text.trim()) return this.turnFailed(turn, heard, brain, "empty answer");
    this.stopTurn(true);
  }

  private turnFailed(turn: ActiveTurn, heard: string, brain: Brain, reason: string): void {
    if (this.turn !== turn) return;
    const spoke = !!turn.speech?.text.trim();
    this.stopTurn(true);
    this.log("error", { detail: scrub(`turn: ${reason}`) });
    if (brain === this.deps.fallback) {
      if (!spoke) this.say(this.next("holding"));
      return;
    }
    this.modelFailures++;
    if (spoke) return;
    this.log("fallback", { detail: `failure ${this.modelFailures}` });
    this.runTurn(heard, this.deps.fallback);
  }

  /**
   * Ends the current turn, if any. With `close`, the open utterance is finished properly; after an
   * interrupt it isn't, because Twilio would speak the extra token.
   */
  private stopTurn(close: boolean): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.cancel("filler");
    this.cancel("giveUp");
    turn.abort.abort();
    if (!turn.speech) return;
    // Twilio refuses an empty token, so a reply that was all one token is closed with a space.
    if (close) this.stream(turn.held ?? " ", true);
    turn.held = null;
    turn.speech.open = false;
    turn.speech.record = turn.speech.text;
    if (close) this.followSpeech();
  }

  private stream(token: string, last: boolean): void {
    this.deps.send({ type: "text", token, last, preemptible: true });
  }

  private whichOne(): string {
    const labels = this.deps.engine.controls(this.state).map((c) => c.label);
    if (!labels.length) return this.next("holding");
    if (labels.length === 1) return `Which one? I've only got ${labels[0]}.`;
    return `Which one? I've got ${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}.`;
  }

  // The clock

  private tick(): void {
    this.timer("tick", TICK_MS, () => this.tick());
    const result = this.deps.engine.tick(this.state, this.deps.now());
    if (result) {
      this.state = result.state;
      this.showState();
      if (this.state.ending) return this.conclude(result.line);
      if (result.line) this.owed = result.line;
    }
    this.whenIdle();
  }

  private busy(): boolean {
    return this.speech.length > 0 || this.turn !== null || this.pending !== null || this.afterCut !== null
      || this.closing !== null || this.deps.now() < this.awaitWordsUntil || this.deps.now() < this.clientUntil;
  }

  private whenIdle(): void {
    if (this.busy()) return;
    this.roomDescribed();
    if (this.owedResult) {
      const line = this.owedResult;
      this.owedResult = null;
      return this.say(line);                        // once more only, however often it's talked over
    }
    if (this.owed) {
      const line = this.owed;
      this.owed = null;
      return this.say(line);
    }
    const now = this.deps.now();
    const rested = now - this.quietSince >= THINKING_MS;
    if (!rested && this.state.room !== "handsoff") return;
    // Once the caller has gone quiet, tooQuiet decides when Wren panics. In the last room quiet is the point.
    if (this.quietStage > 0 && this.state.room !== "handsoff") return;
    // Talking non-stop in the last room only holds Wren off for so long, or there'd be nothing to stop.
    if (!rested && now - this.settledAt < BREATHER_MS) return;
    const plan = this.deps.engine.impulse(this.state, rested ? now : now - OVERDUE_MS, "tick");
    if (plan) this.startPlan(plan);
  }

  private callerActive(): void {
    this.quietStage = 0;
    this.quietSince = this.deps.now();
    this.watchQuiet();
  }

  /** Wren has finished speaking. A silence already under way keeps its start, or it would never reach goodbye. */
  private wentQuiet(): void {
    if (this.quietStage === 0) this.quietSince = this.deps.now();
    this.watchQuiet();
  }

  private watchQuiet(): void {
    const due = [STILL_THERE_MS, NERVOUS_MS, GOODBYE_MS][this.quietStage];
    if (due === undefined || this.closing !== null) return this.cancel("quiet");
    this.timer("quiet", this.quietSince + due - this.deps.now(), () => this.tooQuiet());
  }

  private tooQuiet(): void {
    if (this.busy()) return this.timer("quiet", 250, () => this.tooQuiet());
    const stage = this.quietStage++;
    this.watchQuiet();
    if (stage === 0) return this.say(this.next(this.state.room === "handsoff" ? "stillSitting" : "stillThere"));
    if (stage === 1) {
      const plan = this.deps.engine.impulse(this.state, this.deps.now(), "silence");
      if (plan) this.startPlan(plan);
      return;
    }
    this.finishStory("abandoned", this.next("goodbye"));
  }

  // Endings

  private finishStory(ending: Ending, line?: string): void {
    if (this.closing !== null || this.ended) return;
    this.dropPending();
    const result = this.deps.engine.finish(this.state, ending);
    this.state = result.state;
    this.showState();
    this.conclude(line ?? result.line, line === undefined);
  }

  /** Speaks the ending line, waits for it to be heard, then ends the call. */
  private conclude(line: string, score = true): void {
    if (this.closing === null && score && this.closest !== null && this.state.ending !== "abandoned") {
      line = `${line} ${this.deps.line("closest", this.closest)}`.trim();
    }
    this.closing = line;
    this.stopTurn(true);
    if (this.pending) {
      // The story ended while a hand was still on its way, so that action never happened.
      const control = this.pending.control;
      this.pending = null;
      this.deps.watch({ type: "action", control, phase: "stopped" });
      this.log("settled", { ms: this.deps.now() - this.pendingSince, detail: `${control} stopped` });
    }
    this.fileDeferred();
    this.afterCut = this.owed = this.owedResult = this.late = null;
    for (const name of ["tick", "quiet", "afterCut", "hurry", "push"]) this.cancel(name);
    this.save();
    if (!line.trim()) return this.finalise(true);
    this.speakEnding(line);
  }

  private speakEnding(line: string): void {
    this.say(line, "last");
  }

  private hardEnd(): void {
    if (this.ended) return;
    this.stopTurn(false);
    this.dropPending();
    if (!this.state.ending) this.state = this.deps.engine.finish(this.state, "timeout").state;
    this.finalise(true);
  }

  private finalise(sendEnd: boolean): void {
    if (this.ended) return;
    this.ended = true;
    this.running = false;
    this.clearTimers();
    this.speech = [];
    const ending = this.state.ending ?? "abandoned";
    if (sendEnd) this.deps.send({ type: "end" });
    this.log("ended", { ms: this.opened ? this.deps.now() - this.startedAt : 0, detail: ending });
    this.deps.watch({ type: "ended", ending });
    this.save();
    const { mistakes } = this.state;
    const result: CallResult = { ending, lastMistake: mistakes[mistakes.length - 1] ?? null, forget: this.forget };
    this.deps.onEnd(result);
  }

  // Saving

  snapshot(): unknown {
    const s: Snapshot = {
      v: 1, state: this.state, history: this.history, pending: this.pending, startedAt: this.startedAt,
      opened: this.opened, ended: this.ended, closing: this.closing, lastSaid: this.lastSaid,
      owed: this.afterCut ?? this.owedResult ?? this.owed, modelFailures: this.modelFailures, relayErrors: this.relayErrors,
      forget: this.forget, taught: this.taught, closest: this.closest, used: this.used,
    };
    return structuredClone(s);
  }

  /** Loads a snapshot. A plan still pending in it was lost with the socket, so the next setup cancels it. */
  restore(x: unknown): void {
    if (typeof x !== "object" || x === null || (x as Snapshot).v !== 1) return;
    const s = structuredClone(x) as Snapshot;
    this.clearTimers();
    this.running = false;
    this.speech = [];
    this.turn = null;
    this.state = s.state;
    this.history = s.history;
    this.pending = s.pending;
    this.pendingSince = this.deps.now();
    this.startedAt = s.startedAt;
    this.opened = s.opened;
    this.ended = s.ended;
    this.closing = s.closing;
    this.lastSaid = s.lastSaid;
    this.owed = s.owed;
    this.modelFailures = s.modelFailures;
    this.relayErrors = s.relayErrors;
    this.forget = s.forget;
    this.taught = s.taught;
    this.closest = s.closest;
    this.used = s.used;
  }

  private save(): void {
    this.deps.save(this.snapshot());
  }

  private showState(): void {
    const { room, water } = this.state;
    const key = `${room} ${water}`;
    if (key === this.shown) return;
    this.shown = key;
    this.deps.watch({ type: "state", room, water });
  }

  private log(ev: LogEvent["ev"], more: { ms?: number; detail?: string } = {}): void {
    this.deps.log({ at: this.deps.now(), callSid: this.callSid, ev, ...more });
  }

  // Timers. Starting one replaces any other of the same name.

  private timer(name: string, ms: number, fn: () => void): void {
    this.cancel(name);
    this.timers.set(name, this.deps.later(Math.max(0, ms), () => {
      this.timers.delete(name);
      if (!this.ended) fn();
    }));
  }

  private cancel(name: string): void {
    this.timers.get(name)?.();
    this.timers.delete(name);
  }

  private clearTimers(): void {
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }
}

// Words

function duration(s: Speech): number {
  return (s.text.length / CHARS_PER_SECOND) * 1000;
}

function joined(p: ActionPlan): string {
  return /\s$/.test(p.leadIn) || !p.leadIn ? p.leadIn + p.commitPhrase : `${p.leadIn} ${p.commitPhrase}`;
}

/** Lower case, no punctuation, single spaces. Apostrophes vanish, so "it's" and "its" match. */
function plain(text: string): string {
  return text.toLowerCase().replace(/['’‘`]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function phraseHeard(heard: string, plan: ActionPlan): boolean {
  const phrase = plain(plan.commitPhrase);
  if (!phrase) return false;
  let text = plain(heard);
  const leadIn = plain(plan.leadIn);
  const at = leadIn ? text.indexOf(leadIn) : -1;
  if (at >= 0) text = text.slice(at + leadIn.length);
  return ` ${text} `.includes(` ${phrase} `);
}

/** How much of the lead-in was still to come when the caller cut in. Null if we can't tell. */
function wordsToSpare(heard: string, plan: ActionPlan): number | null {
  const text = ` ${plain(heard)}`;
  const leadIn = plain(plan.leadIn).split(" ");
  const all = [...leadIn, ...plain(plan.commitPhrase).split(" ")];
  for (let n = all.length; n > 0; n--) {
    if (text.endsWith(` ${all.slice(0, n).join(" ")}`)) return Math.max(0, leadIn.length - n);
  }
  return null;
}

/** "Stopped! What instead?" with something put in after the first sentence. */
function afterFirst(line: string, extra: string): string {
  if (!extra) return line;
  const m = /^[^.!?]*[.!?]+ /.exec(line);
  return m ? `${m[0]}${extra} ${line.slice(m[0].length)}` : `${line} ${extra}`;
}

/** Mentions something on a panel, so a sentence that starts with "no" or "wait" may be more than a stop. */
function namesControl(text: string): boolean {
  return /\b(red|blue|green|button|tagged|(number|switch|breaker) (one|1)|two|three|four|[2-4]|(left|right|middle|first|second|third|fourth|last) (one|wheel|switch))\b/
    .test(plain(text));
}

function presses(text: string): boolean {
  return /\b(press|push|touch|hit)\b/.test(plain(text));
}

/** What kind of thing arrived, without its contents, which could be words the caller said. */
function shape(value: unknown): string {
  if (Array.isArray(value)) return `array of ${value.length}`;
  if (typeof value === "object" && value !== null) return `object with ${Object.keys(value).join(", ")}`;
  return typeof value;
}

const STOP = /^(?:(?:oh|ok|okay|hey|um|uh|wren|please|yeah) )*(?:stop|wait|no|dont|do not|hands off)\b/;

function isStop(text: string): boolean {
  // "No problem" and "don't worry" aren't refusals.
  return STOP.test(plain(text).replace(/\b(no (worries|problem|pressure|rush)|(dont|do not) (worry|panic))\b/g, "").trim());
}

/** "Wait, what does the card say?" stops Wren and still wants an answer. "Stop what you're doing" doesn't. */
function asksSomething(text: string): boolean {
  return /\b(what|which|where|how|why|read|describe|repeat|tell me)\b/.test(
    plain(text).replace(/\bwhat(ever)? (youre|you are|your) (doing|touching)\b/g, ""));
}

/**
 * "No, the blue one" and "wait, throw three" stop one thing and ask for another. Returns the second part,
 * for the rule-based parser. Anything that might be a "don't" returns null.
 */
function redirect(text: string): string | null {
  const rest = plain(text).replace(/^(?:(?:oh|ok|okay|hey|um|uh|wren|please|yeah|no|wait) )+/, "");
  if (/\b(no|not|dont|do not|never|stop|leave|nothing|hands off|wait|without|touch|what|which|is|why)\b/.test(rest)) return null;
  const command = /^(turn|open|throw|flip|press|push|pull|try|use|do|go for)\b/.test(rest);
  const named = /^(the |number |switch |breaker )?\w+( (one|wheel|switch|breaker))$|^(number|switch|breaker) \w+$/.test(rest);
  return command || named ? rest : null;
}

const AGREE = new Set(("yes yeah yep yup sure ok okay do it go on ahead carry keep going thats right exactly correct "
  + "please turn throw press push pull open that wren definitely absolutely").split(" "));

function isAgreement(text: string): boolean {
  const words = plain(text).split(" ");
  return /^(yes|yeah|yep|yup|sure|ok|okay|do it|go on|go ahead|go for it|carry on|keep going|thats right|right|exactly|correct|please)\b/
    .test(words.join(" ")) && words.every((w) => AGREE.has(w) || w === "for");
}

function asOnOff(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : null;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["on", "true", "start", "started", "1"].includes(v)) return true;
    if (["off", "false", "stop", "stopped", "end", "ended", "0"].includes(v)) return false;
    return null;
  }
  if (typeof value === "object" && value !== null) {
    const o = value as Record<string, unknown>;
    return asOnOff(o.value ?? o.state ?? o.status ?? o.speaking);
  }
  return null;
}

/** Error text comes from outside, so take out anything that could be a phone number. */
function scrub(text: string): string {
  return text.replace(/\+?\d[\d\s().-]{5,}\d/g, "[number]").slice(0, 200);
}
