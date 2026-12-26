import { describe, expect, it } from "vitest";
import type { ActionPlan, GameState } from "../src/contracts.ts";
import { pickLine } from "../src/agent/lines.ts";
import { engine } from "../src/game/engine.ts";
import { makePanel } from "../src/game/panel.ts";
import { normalise, rightControl, wrongControl } from "./harness.ts";

const T = 1_800_000_000_000;
const SEEDS = Array.from({ length: 300 }, (_, i) => i * 7919 + 1);

function freeze<V>(o: V): V {
  if (o && typeof o === "object") { Object.values(o).forEach(freeze); Object.freeze(o); }
  return o;
}
const make = (seed: number) => freeze(engine.create(seed, T));
function act(s: GameState, control: string, now = T + 1000, source: ActionPlan["source"] = "caller") {
  const p = engine.plan(s, control, source);
  expect(p, `no plan for ${control} in ${s.room}`).not.toBeNull();
  return freeze(engine.commit(s, p!, now).state);
}
const breakersRoom = (seed: number) => act(make(seed), rightControl(make(seed)));
const lastRoom = (seed: number, now = T + 2000) => {
  const b = breakersRoom(seed);
  return act(b, rightControl(b), now);
};
/** Tick once a second, as the session does. */
function tickTo(s: GameState, from: number, to: number) {
  for (let now = from + 1000; now <= to && !s.ending; now += 1000) s = engine.tick(s, now)?.state ?? s;
  return s;
}

describe("panel, across many seeds", () => {
  it("is well formed and replayable", () => {
    for (const seed of SEEDS) {
      const s = make(seed);
      expect(s).toMatchObject({ seed, room: "wheels", water: 60, ending: null, mistakes: [], startedAt: T, roomSince: T });
      expect(new Set(s.wheels.map((w) => w.colour)).size).toBe(3);
      expect(s.wheels.filter((w) => w.tagged)).toHaveLength(1);
      expect(s.breakers.map((b) => b.n)).toEqual([1, 2, 3, 4]);
      expect(s.breakers.every((b) => b.lamp === "green" || b.lamp === "amber")).toBe(true);
      expect(engine.create(seed, T)).toEqual(s);
      expect(makePanel(seed)).toEqual({ wheels: s.wheels, breakers: s.breakers });
    }
  });

  it("varies: every tag position, wheel order and amber count turns up", () => {
    const tags = new Set<number>(), orders = new Set<string>(), ambers = new Set<number>();
    for (const seed of SEEDS) {
      const p = makePanel(seed);
      tags.add(p.wheels.findIndex((w) => w.tagged));
      orders.add(p.wheels.map((w) => w.colour).join());
      ambers.add(p.breakers.filter((b) => b.lamp === "amber").length);
    }
    expect([...tags].sort()).toEqual([0, 1, 2]);
    expect(orders.size).toBe(6);
    expect([...ambers].sort()).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("what Wren can see", () => {
  it("names the wheels and never gives the answer", () => {
    for (const seed of SEEDS.slice(0, 100)) {
      const s = make(seed);
      const seen = engine.visible(s).toLowerCase();
      for (const w of s.wheels) expect(seen).toContain(w.colour.toLowerCase());
      const answer = rightControl(s).split(":")[1]!;
      expect(seen).not.toMatch(new RegExp(`(open|turn) the ${answer}\\b|answer|correct`));
      const b = breakersRoom(seed);
      const n = rightControl(b).split(":")[1]!;
      const word = ["", "one", "two", "three", "four"][Number(n)];
      // the card itself may be read out, and it always says this whatever the lamps show
      expect(engine.visible(b).toLowerCase()).toContain("no ambers, throw four");
      expect(engine.visible(b).toLowerCase().replace("no ambers, throw four", "")).not.toMatch(new RegExp(`throw (breaker |switch |number )?(${n}|${word})\\b|answer|correct`));
    }
  });

  it("lists the controls of the current room", () => {
    const s = make(3);
    expect(engine.controls(s).map((c) => c.id)).toEqual(expect.arrayContaining(s.wheels.map((w) => `wheel:${w.colour}`)));
    const b = breakersRoom(3);
    expect(engine.controls(b).map((c) => c.id)).toEqual(expect.arrayContaining(["breaker:1", "breaker:2", "breaker:3", "breaker:4"]));
    expect(engine.controls(lastRoom(3)).map((c) => c.id)).toContain("button:red");
  });
});

describe("plans and moves", () => {
  it("builds a plan whose commit phrase is not already in the lead-in", () => {
    for (const seed of SEEDS.slice(0, 100)) {
      for (const s of [make(seed), breakersRoom(seed)]) {
        for (const c of [rightControl(s), wrongControl(s)]) {
          for (const source of ["caller", "impulse"] as const) {
            const p = engine.plan(s, c, source)!;
            expect(p).toMatchObject({ control: c, source });
            expect(normalise(p.leadIn)).not.toBe("");
            expect(normalise(p.commitPhrase)).not.toBe("");
            expect(normalise(p.leadIn)).not.toContain(normalise(p.commitPhrase));
          }
        }
      }
    }
  });

  it("has no plan for a control that does not exist", () => {
    for (const c of ["wheel:purple", "breaker:9", "system:win", ""])
      expect(engine.plan(make(1), c, "caller")).toBeNull();
  });

  it("right takes off ten and moves on; wrong adds twelve and stays", () => {
    for (const seed of SEEDS) {
      const s = make(seed);
      const good = act(s, rightControl(s));
      expect(good.room).toBe("breakers");
      expect(good.water).toBe(50);
      expect(good.mistakes).toEqual([]);
      expect(good.impulsesUsed).toBe(0);
      const bad = act(s, wrongControl(s));
      expect(bad.room).toBe("wheels");
      expect(bad.water).toBe(72);
      expect(bad.mistakes).toEqual([wrongControl(s)]);
      const third = act(good, rightControl(good));
      expect(third.room).toBe("handsoff");
      expect(third.water).toBe(40);
      expect(third.handsOffSince).toBe(T + 1000);
    }
  });

  it("cancel leaves the world alone", () => {
    const s = make(5);
    const after = engine.cancel(s, engine.plan(s, wrongControl(s), "caller")!, T + 1000).state;
    expect(after).toMatchObject({ room: "wheels", water: 60, mistakes: [], ending: null });
  });

  it("finish sets the ending", () => {
    for (const ending of ["saved", "carpark", "timeout", "abandoned"] as const)
      expect(engine.finish(make(2), ending).state.ending).toBe(ending);
  });
});

describe("water and endings", () => {
  it("rises one every six seconds", () => {
    for (const seed of SEEDS.slice(0, 30)) {
      const s = tickTo(make(seed), T, T + 60_000);
      expect(s.water).toBeGreaterThanOrEqual(69);
      expect(s.water).toBeLessThanOrEqual(70);
      expect(s.ending).toBeNull();
    }
  });

  it("floods the car park at a hundred", () => {
    const s = tickTo(make(4), T, T + 300_000);
    expect(s.ending).toBe("carpark");
    expect(s.water).toBeGreaterThanOrEqual(100);
  });

  it("floods on the move that takes it over", () => {
    let s = make(4);
    for (let i = 0; i < 4 && !s.ending; i++) s = act(s, wrongControl(s));
    expect(s.ending).toBe("carpark");
  });
});

describe("impulses", () => {
  it("rooms one and two: one wrong impulse, twelve seconds in", () => {
    for (const seed of SEEDS.slice(0, 100)) {
      for (const s of [make(seed), breakersRoom(seed)]) {
        const from = s.roomSince;
        expect(engine.impulse(s, from + 11_000, "tick")).toBeNull();
        const p = engine.impulse(s, from + 12_100, "tick");
        expect(p?.source).toBe("impulse");
        expect(p!.control).not.toBe(rightControl(s));
        const after = engine.cancel(s, p!, from + 13_000).state;
        expect(engine.impulse(after, from + 40_000, "tick")).toBeNull();
        expect(engine.impulse(after, from + 40_000, "silence")).toBeNull();
      }
    }
  });

  it("silence brings the impulse forward", () => {
    expect(engine.impulse(make(8), T + 1000, "silence")?.source).toBe("impulse");
  });

  it("the last room: two grabs at the red button, at five and twelve seconds", () => {
    let s = lastRoom(9);
    const since = s.handsOffSince!;
    expect(engine.impulse(s, since + 4_000, "tick")).toBeNull();
    for (const at of [5_100, 12_100]) {
      const p = engine.impulse(s, since + at, "tick");
      expect(p?.control, `impulse at ${at}`).toBe("button:red");
      s = engine.cancel(s, p!, since + at + 1000).state;
      expect(s.handsOffSince).toBe(since);
    }
    expect(engine.impulse(s, since + 19_000, "tick")).toBeNull();
    s = tickTo(s, since + 13_000, since + 21_000);
    expect(s.ending).toBe("saved");
    expect(s.room).toBe("done");
  });

  it("is not saved before twenty seconds are up", () => {
    const s = lastRoom(9);
    expect(tickTo(s, s.handsOffSince!, s.handsOffSince! + 19_000).ending).toBeNull();
  });

  it("a touch that lands adds twelve and restarts the twenty seconds", () => {
    const s = lastRoom(9);
    const since = s.handsOffSince!;
    const p = engine.impulse(s, since + 5_100, "tick")!;
    const after = engine.commit(s, p, since + 8_000).state;
    expect(after.water).toBe(s.water + 12);
    expect(after.handsOffSince).toBe(since + 8_000);
    expect(tickTo(after, since + 8_000, since + 27_000).ending).toBeNull();
  });
});

describe("ignoring Wren in the last room", () => {
  it("a touch brings both reaches back, so waiting never wins", () => {
    let s = lastRoom(9);
    for (let i = 0; i < 8 && !s.ending; i++) {
      const at = s.handsOffSince! + 5_100;
      s = engine.commit(s, engine.impulse(s, at, "tick")!, at + 3_000).state;
      expect(s.impulsesUsed).toBe(0);
      s = tickTo(s, at + 3_000, at + 3_100);
    }
    expect(s.ending).toBe("carpark");
  });
});

describe("Wren's wording", () => {
  it("doesn't repeat itself from one action to the next", () => {
    for (const seed of SEEDS.slice(0, 50)) {
      let s = make(seed);
      const leads: string[] = [], replies: string[] = [];
      for (let i = 0; i < 4; i++) {
        const p = engine.plan(s, wrongControl(s), "caller")!;
        const r = engine.cancel(s, p, T);
        leads.push(p.leadIn); replies.push(r.line);
        s = r.state;
      }
      expect(new Set(leads).size).toBe(4);
      expect(new Set(replies).size).toBe(4);
    }
  });

  it("only makes a fuss of a close call", () => {
    expect(pickLine("toSpare", 3)).toBe("Three words to spare!");
    expect(pickLine("toSpare", 1)).toBe("One word to spare!");
    expect(pickLine("toSpare", 9)).toBe("");
    expect(pickLine("closest", 2)).toContain("two words to spare");
  });
});
