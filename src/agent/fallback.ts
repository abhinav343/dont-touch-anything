import type { Brain, BrainEvent, ControlId, GameState, Turn } from "../contracts.ts";
import { engine } from "../game/engine.ts";
import {
  AI_LINE, cardText, describe, EMERGENCY_LINE, INTRO_LINE, lampLine, LOST_LINES, nameOf, openingLine, pickLine,
  SITTING_LINE, THINKING_LINES, waterLine, whichAgain, whichOne, YOU_DECIDE_LINE,
} from "./lines.ts";

// Understands enough plain speech to finish the game with no model at all.

type Answer =
  | { act: ControlId } | { tool: "hold_still" | "end_call" | "forget_me" } | { say: string };

const NUMBER: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, "1": 1, "2": 2, "3": 3, "4": 4,
  first: 1, second: 2, third: 3, fourth: 4,
};

function normal(text: string): string {
  return text.toLowerCase()
    .replace(/[\u2018\u2019'`]/g, "")
    .replace(/\b(do not|does not|did not)\b/g, "dont").replace(/\bcan not\b/g, "cannot")
    .replace(/\b(anything|everything|any of them) but\b/g, "not")
    // "No, I said the blue one" corrects us, just as "I meant" does.
    .replace(/\bi (said|told you)\b/g, "i meant")
    // Negative words that aren't refusals.
    .replace(/\b(dont (worry|panic|be \w+|stop|wait|hesitate)|no (worries|problem|pressure|rush)|why (dont you|not)|not to worry|nothing wrong)\b/g, " ")
    .replace(/\b(wait|hang on|hold on)?\s*(just )?(a|one) (sec|second|moment|minute|mo)\b/g, " wait ")
    .replace(/[^a-z0-9,.;:!?\s]/g, " ")
    .replace(/\s+/g, " ").trim();
}

const REFUSE = /\b(dont|never|not|stop|leave|avoid|without|isnt|wasnt|no|cannot|cant|didnt|wont|wouldnt|shouldnt|mustnt|except|nothing|let go|away from|rather than|instead of|(?<!(?:turn|switch) )off)\b/;
const PRESSING = /\b(press|push|touch|hit)\b/;          // the only way to ask for the button nobody should touch
const STOPPING = /\b(stop|wait|hold|dont|hands off|freeze|nothing|no|nope|never|leave|stay|let go|halt|careful|touch)\b/;
const VERB = /\b(turn|open|throw|flip|pull|push|press|hit|try|do|use|go|switch|twist|spin|choose|pick|take|want|grab|crank|lets|yank)\b/;

const POSITION = "(leftmost|rightmost|left|right|middle|centre|center|first|second|third|fourth|last)";

interface Found { id: ControlId | null; at: number }       // null id: a control that isn't here

/** Every control named in a clause, with where it was said. */
function mentions(clause: string, s: GameState, before: ControlId | null): Found[] {
  const found: Found[] = [];
  let text = clause;
  // Each match is blanked out so that its words can't be counted twice.
  const take = (re: RegExp, id: (m: RegExpExecArray) => ControlId | null | undefined) => {
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const hit = id(m);
      if (hit !== undefined) found.push({ id: hit, at: m.index });
      text = text.slice(0, m.index) + "#".repeat(m[0].length) + text.slice(m.index + m[0].length);
    }
  };

  const row: ControlId[] = s.room === "wheels" ? s.wheels.map((w) => `wheel:${w.colour}`)
    : s.room === "breakers" ? s.breakers.map((b) => `breaker:${b.n}`) : [];

  if (s.room === "handsoff") {
    take(/\b(button|red( one)?|(press|push|touch|hit) it)\b/, () => "button:red");
    take(/\b(wheel|breaker|lever)s?\b/, () => null);
    return found;
  }

  const last = row.length - 1;
  const place = (word: string): number | null => {
    switch (word) {
      case "leftmost": case "left": case "first": return 0;
      case "rightmost": case "right": case "last": return last;
      case "second": return 1;
      case "third": return 2;
      case "fourth": return 3;
      default: return last % 2 === 0 ? last / 2 : null;     // no middle in a row of four
    }
  };
  const at = (i: number | null) => (i === null ? null : row[i] ?? null);

  // "the one to the left of the blue one": looking along the row, not working out the card.
  if (s.room === "wheels") {
    const colours = s.wheels.map((w) => w.colour).join("|");
    take(new RegExp(`\\b(left|right) (?:hand side )?(?:of|from) (?:the )?(${colours}|tagged|tag|it|that)\\b`), (m) => {
      const from = m[2] === "it" || m[2] === "that" ? row.indexOf(before ?? "")
        : s.wheels.findIndex((w) => w.colour === m[2] || (m[2]!.startsWith("tag") && w.tagged));
      return from < 0 ? null : at(from + (m[1] === "left" ? -1 : 1));
    });
    take(new RegExp(`\\b(${colours})\\b`), (m) => `wheel:${m[1]}`);
    take(/\b(yellow|orange|purple|pink|white|black|amber)\b/, () => null);
    take(/\b(tagged (one|wheel)|(one|wheel) with the tag)\b/, () => at(s.wheels.findIndex((w) => w.tagged)));
  }
  take(/\b(first|second|third) (?:one |wheel |switch |breaker )?from the (left|right)\b/,
    (m) => at(m[2] === "left" ? NUMBER[m[1]!]! - 1 : last + 1 - NUMBER[m[1]!]!));
  take(new RegExp(`\\b(?:on|to|at) (?:the|your) (?:far )?${POSITION}\\b`), (m) => at(place(m[1]!)));
  take(new RegExp(`\\b(?:far )?${POSITION} (?:hand )?(?:one|wheel|switch|breaker|lever)\\b`), (m) => at(place(m[1]!)));
  take(/\b(leftmost|rightmost|middle)\b/, (m) => at(place(m[1]!)));

  if (s.room === "breakers") {
    const pick = (n: number | undefined) => (n && n <= 4 ? `breaker:${n}` : null);
    // Counting lamps out loud isn't choosing a switch.
    take(/\b(one|two|three|four|[1-4]) (?:\w+ )?(?:ambers?|greens?|lamps?|lights?|of)\b/, () => undefined);
    take(/\b(?:number|switch|breaker|lever)s? (?:number )?(one|two|three|four|\d+)\b/, (m) => pick(NUMBER[m[1]!]));
    take(/\b(?:number|breaker|lever|switch(?! (?:to|for) (?:one|two|three|four|\d)))s? (to|too|for|won|free|tree)\b/,
      (m) => pick({ to: 2, too: 2, for: 4, won: 1, free: 3, tree: 3 }[m[1]!]));
    take(/\b(the|that|this|which|amber|green) one\b/, (m) => {
      const lit = s.breakers.filter((b) => b.lamp === m[1]);
      if (m[1] !== "amber" && m[1] !== "green") return undefined;
      return lit.length === 1 ? pick(lit[0]!.n) : null;
    });
    take(/\b(one|two|three|four|\d+)\b/, (m) => pick(NUMBER[m[1]!]));
    take(/\b(wheel|red|blue|yellow)\b/, () => null);
  } else {
    take(/\b(switch|breaker|lever|button)\b/, () => null);
  }
  return found.sort((a, b) => a.at - b.at);
}

const QUESTION = /^(so |and |okay |ok |right |well )*(what|whats|which|whichs|is|are|does|did|where|wheres|how|why|whos|should|shall|have|tell me|describe|do you|can you (see|read|tell|describe|repeat|say)|could you (read|tell|describe|repeat|say))\b/;
const DESCRIBING = /\b(is|has|was|are|got|says?|said|looks?)\b/;

interface Reading { wanted: ControlId[]; unknown: boolean; refused: boolean; asked: boolean; unsure: boolean }

function read(text: string, s: GameState): Reading {
  const unsure = /\b(not sure|dont know|no idea|not certain)\b/.test(text);
  const clauses = text
    .replace(/\b(not sure|dont know|no idea|not certain)\b/g, " ")
    // "no, the red one" often arrives without its comma.
    .replace(/\b(no|wait|sorry|okay|ok|yes|yeah|actually) (?=(the|turn|open|throw|try|do|press|push|flip|pull|number|its|i mean|i meant|what|read|can|could)\b)/g, "$1, ")
    .replace(/\b(stop) (?=(turn|open|throw|try|do|press|push|flip|pull) )/g, "$1, ")
    .replace(/\b(but|then|so|and|instead(?! of)|because|actually|i mean|i meant|sorry)\b/g, ", $1 ")
    .split(/[,.;:!]|(?<=\?)/).map((c) => c.trim()).filter(Boolean);

  let wanted: ControlId[] = [];
  const no = new Set<ControlId>();
  let unknown = false, refused = false, asked = false;
  let before: ControlId | null = null;
  let recent: ControlId[] = [];
  let carrying = false;                              // "don't touch the red and the blue"

  for (const c of clauses) {
    const isQuestion = QUESTION.test(c) || (c.endsWith("?") && !VERB.test(c));
    const all = mentions(c, s, before);
    const here = all.filter((f): f is { id: ControlId; at: number } => f.id !== null);
    const refusal = REFUSE.exec(c);
    if (isQuestion) {
      asked = true;
    } else if (refusal) {
      refused = true;
      const after = here.filter((f) => f.at > refusal.index);
      const bad = after.length ? after.map((f) => f.id) : here.length ? here.map((f) => f.id)
        : /\b(it|that|one|this)\b/.test(c) || !VERB.test(c) ? recent : [];
      for (const id of bad) no.add(id);
      wanted = wanted.filter((id) => !no.has(id));
      if (after.length) {
        for (const f of here) if (f.at < refusal.index && !no.has(f.id)) wanted.push(f.id);
      }
    } else if (all.length) {
      if (carrying && /^and\b/.test(c) && !VERB.test(c)) {
        for (const f of here) no.add(f.id);
      } else if (s.room === "handsoff" ? PRESSING.test(c) : VERB.test(c) || !DESCRIBING.test(c)) {
        if (/^(actually|i mean|i meant|sorry|instead)\b/.test(c)) wanted = [];
        for (const f of all) {
          if (f.id === null) unknown = true;
          else { wanted.push(f.id); no.delete(f.id); }
        }
      }
    }
    carrying = refusal !== null || (carrying && /^and\b/.test(c));
    if (here.length) {
      recent = here.map((f) => f.id);
      before = recent[recent.length - 1]!;
    }
  }
  return { wanted: [...new Set(wanted)], unknown, refused, asked, unsure };
}

/** The one control Wren named in their last few lines, for "yes, do it". */
function lastNamed(s: GameState, history: Turn[], lines: number): ControlId | null {
  const controls = engine.controls(s);
  for (const t of history.filter((h) => h.who === "wren").slice(-lines).reverse()) {
    const hits = controls.filter((c) => t.text.toLowerCase().includes(nameOf(c.id)!));
    if (hits.length) return hits.length === 1 ? hits[0]!.id : null;
  }
  return null;
}

/** The first of these that Wren hasn't said in this call. */
function fresh(pool: readonly string[], history: Turn[]): string {
  return pool.find((line) => !history.some((h) => h.text.includes(line))) ?? pool[history.length % pool.length]!;
}

function understand(heard: string, s: GameState, history: Turn[]): Answer {
  const t = normal(heard);
  const has = (re: RegExp) => re.test(t);
  const wren = history.filter((h) => h.who === "wren");
  const lastLine = wren[wren.length - 1]?.text ?? "";

  if (has(/\b(real emergency|ambulance|heart attack|chest pains?|cant breathe|kill myself|hurt myself|not breathing|bleeding|house is on fire|call (911|999|112))\b/)) return { say: EMERGENCY_LINE };
  if (has(/\b(forget (about )?me|forget (everything about|my (number|details))|delete my|erase (me|my))\b/)) return { tool: "forget_me" };
  if (has(/\b(are you|is this|am i (talking|speaking) to|you)( \w+){0,3} (ai|a i|robot|bot|machine|computer|human|real|recording|person)\b/)) return { say: AI_LINE };

  const ask = () => (/^Just say|Which (one|switch)\?/.test(lastLine) ? whichAgain(s) : whichOne(s));
  const r = read(t, s);
  if (!r.unsure && r.wanted.length === 1 && !r.unknown) return { act: r.wanted[0]! };
  if (r.wanted.length || r.unknown) return { say: ask() };

  if (has(/\b(bye|goodbye|good night|hang up|hanging up|gotta go|got to go|have to go|need to go|end the call|quit|im done|stop the (game|call))\b/)) return { tool: "end_call" };

  // "Wait, what can you see?" is a question. "Stop! What are you doing?" is still a stop.
  const shouted = has(/\b(stop|dont|hands off|freeze|halt|let go)\b/);
  if (!shouted) {
    if (has(/\b(repeat|say (that|it) again|pardon|come again|one more time|what did you say|didnt (catch|hear)|what was that)\b/) || /^(what|sorry|huh|eh)[?.! ]*$/.test(t)) {
      return { say: lastLine || pickLine("nothingToRepeat", history.length) };
    }
    if (has(/\b(who are you|whos (this|that|there)|help|how do (i|we) play|how does (this|it) work|whats (this|going on)|what (do|should|am|can) i( \w+)? (do|doing|say))\b/)) {
      return { say: lastLine.includes(INTRO_LINE) ? describe(s) : INTRO_LINE };
    }
    if (has(/\b(card|rules?|instructions?|manual)\b/)) return { say: cardText(s.room) };
    if (has(/\b(water|how (high|bad|deep|long)|level|gauge)\b/)) return { say: waterLine(s) };
    if (s.room === "breakers" && has(/\b(lamps?|lights?|ambers?|greens?)\b/)) return { say: lampLine(s) };
    if (has(/\b(you (decide|choose|pick)|up to you|your (choice|call))\b/)) return { say: YOU_DECIDE_LINE };
    if (r.asked || has(/\b(see|look|describe|colou?rs?|lamps?|lights?|tag|tagged|panel|in front|read)\b/)) return { say: describe(s) };
  }
  const musing = has(/\b(think|thinking|hang on|let me|hmm*|ooh|wow|dont know|not sure|no idea)\b/);
  if (r.unsure || (musing && !r.refused)) return { say: fresh(THINKING_LINES, history) };
  if (r.refused || has(STOPPING)) return { tool: "hold_still" };

  if (has(/\b(yes|yeah|yep|yup|sure|(do|turn|open|throw|flip|push|pull) it|go on|go ahead|go for it|please|okay|ok|correct|exactly|thats (it|right|the one))\b/)) {
    if (/(read you|want) the card/i.test(lastLine)) return { say: cardText(s.room) };
    if (/ready for the panel/i.test(lastLine)) return { say: describe(s) };
    // Here "okay" agrees with the card. Pressing the button has to be asked for by name.
    if (s.room === "handsoff") return { say: SITTING_LINE };
    // A bare "okay" only answers the last thing Wren said.
    const named = lastNamed(s, history, has(/\b(it|go)\b/) ? 2 : 1);
    if (named) return { act: named };
    return { say: ask() };
  }
  if (has(/\bready\b/)) return { say: describe(s) };
  if (has(/\b(hi|hello|hey|who)\b/)) return { say: lastLine.includes(INTRO_LINE) ? describe(s) : INTRO_LINE };
  if (s.room === "handsoff") return { say: SITTING_LINE };
  return { say: `${fresh(LOST_LINES, history)} ${ask()}` };
}

export const fallback: Brain = {
  opening: openingLine,

  async *respond(i): AsyncGenerator<BrainEvent> {
    if (i.signal.aborted) {
      yield { type: "failed", reason: "aborted" };
      return;
    }
    const started = Date.now();
    const a = understand(i.heard, i.state, i.history);
    if ("act" in a) yield { type: "tool", name: "do_action", control: a.act };
    else if ("tool" in a) yield { type: "tool", name: a.tool };
    else yield { type: "text", token: a.say };
    const ms = Date.now() - started;
    yield { type: "done", ms, firstTokenMs: ms };
  },
};
