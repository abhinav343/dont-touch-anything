import type { ActionPlan, ControlId, Ending, Engine, GameState, Settled } from "../contracts.ts";
import {
  choose, describe, endingLine, nameOf, reaching, rightLine, risingLine, stoppedLine, wrongLine,
} from "../agent/lines.ts";
import { makePanel } from "./panel.ts";

const START_WATER = 60;
const FLOOD = 100;
const MS_PER_LEVEL = 6_000;
const RIGHT = -10;
const WRONG = 12;
const HANDS_OFF_MS = 20_000;
const ROOM_IMPULSES_MS = [12_000];
const HANDS_OFF_IMPULSES_MS = [5_000, 12_000];

function ids(s: GameState): ControlId[] {
  switch (s.room) {
    case "wheels": return s.wheels.map((w) => `wheel:${w.colour}`);
    case "breakers": return s.breakers.map((b) => `breaker:${b.n}`);
    case "handsoff": return ["button:red"];
    case "done": return [];
  }
}

/** The control the card asks for. Never leaves this file. */
function answer(s: GameState): ControlId | null {
  if (s.room === "wheels") {
    const tagged = s.wheels.findIndex((w) => w.tagged);
    return `wheel:${s.wheels[Math.max(0, tagged - 1)]!.colour}`;
  }
  if (s.room === "breakers") {
    return `breaker:${s.breakers.filter((b) => b.lamp === "amber").length || 4}`;
  }
  return null;
}

const end = (s: GameState, ending: Ending): GameState => ({ ...s, room: "done", ending });

function makePlan(s: GameState, control: ControlId, why: "told" | "tick" | "silence"): ActionPlan | null {
  if (s.ending || !ids(s).includes(control)) return null;
  const source = why === "told" ? "caller" : "impulse";
  return {
    id: [s.room, source, control, s.water, s.impulsesUsed, s.mistakes.length].join("/"),
    control,
    source,
    ...reaching(control, why, s.seed + s.settled),
  };
}

export const engine: Engine = {
  create(seed, now) {
    return {
      seed, room: "wheels", water: START_WATER, startedAt: now, lastTickAt: now, roomSince: now,
      ...makePanel(seed),
      handsOffSince: null, impulsesUsed: 0, settled: 0, mistakes: [], ending: null,
    };
  },

  visible: describe,

  controls: (s) => ids(s).map((id) => ({ id, label: nameOf(id) ?? id })),

  plan: (s, control, source) => makePlan(s, control, source === "caller" ? "told" : "tick"),

  impulse(s, now, why) {
    if (s.ending || s.room === "done") return null;
    const handsOff = s.room === "handsoff";
    const due = (handsOff ? HANDS_OFF_IMPULSES_MS : ROOM_IMPULSES_MS)[s.impulsesUsed];
    if (due === undefined) return null;
    const since = handsOff ? (s.handsOffSince ?? s.roomSince) : s.roomSince;
    if (why === "tick" && now - since < due) return null;
    const right = answer(s);
    const wrong = ids(s).filter((id) => id !== right);
    const fresh = wrong.filter((id) => !s.mistakes.includes(id));
    return makePlan(s, choose(fresh.length ? fresh : wrong, s.seed, s.room.length), why);
  },

  commit(s, p, now): Settled {
    if (s.ending || !ids(s).includes(p.control)) return { state: s, line: "" };
    const right = p.control === answer(s);
    const water = Math.max(0, Math.min(FLOOD, s.water + (right ? RIGHT : WRONG)));

    if (right) {
      const handsOff = s.room === "breakers";
      const state: GameState = {
        ...s, water, room: handsOff ? "handsoff" : "breakers", roomSince: now,
        handsOffSince: handsOff ? now : null, impulsesUsed: 0, settled: s.settled + 1,
      };
      return { state, line: rightLine(state) };
    }

    const state: GameState = {
      ...s, water,
      settled: s.settled + 1,
      handsOffSince: s.room === "handsoff" ? now : s.handsOffSince,
      // A touch in the last room starts it all again, reaches included, so it can't be won by waiting.
      impulsesUsed: s.room === "handsoff" ? 0 : s.impulsesUsed + (p.source === "impulse" ? 1 : 0),
      mistakes: [...s.mistakes, p.control],
    };
    if (water >= FLOOD) return { state: end(state, "carpark"), line: endingLine(state, "carpark") };
    return { state, line: wrongLine(state, p.source) };
  },

  cancel(s, p): Settled {
    if (s.ending) return { state: s, line: "" };
    const state = {
      ...s, settled: s.settled + 1, impulsesUsed: s.impulsesUsed + (p.source === "impulse" ? 1 : 0),
    };
    return { state, line: stoppedLine(state, p.source) };
  },

  tick(s, now): Settled | null {
    if (s.ending || s.room === "done") return null;
    // Both reaches must have been stopped first.
    if (s.room === "handsoff" && s.handsOffSince !== null
      && now - s.handsOffSince >= HANDS_OFF_MS && s.impulsesUsed >= HANDS_OFF_IMPULSES_MS.length) {
      return { state: end(s, "saved"), line: endingLine(s, "saved") };
    }
    const levels = Math.floor((now - s.lastTickAt) / MS_PER_LEVEL);
    if (levels < 1) return null;
    const state: GameState = {
      ...s, water: Math.min(FLOOD, s.water + levels), lastTickAt: s.lastTickAt + levels * MS_PER_LEVEL,
    };
    if (state.water >= FLOOD) return { state: end(state, "carpark"), line: endingLine(state, "carpark") };
    return { state, line: risingLine(s.water, state) };
  },

  finish(s, ending): Settled {
    const final = s.ending ?? ending;
    return { state: end(s, final), line: endingLine(s, final) };
  },
};
