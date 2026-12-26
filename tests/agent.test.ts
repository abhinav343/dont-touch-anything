/// <reference types="node" />
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiLike, BrainEvent, GameState, Turn } from "../src/contracts.ts";
import { createBrain } from "../src/agent/brain.ts";
import { fallback } from "../src/agent/fallback.ts";
import { writeLog } from "../src/agent/log.ts";
import { engine } from "../src/game/engine.ts";

afterEach(() => vi.restoreAllMocks());

const state = () => engine.create(21, 1_800_000_000_000);
const MODEL = "@cf/zai-org/glm-4.7-flash";

async function collect(it: AsyncIterable<BrainEvent>) {
  const out: BrainEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const input = (heard: string, s: GameState = state(), history: Turn[] = []) =>
  ({ callSid: "CA1", heard, state: s, history, memory: null, signal: new AbortController().signal });
const spoken = (ev: BrainEvent[]) => ev.map((e) => (e.type === "text" ? e.token : "")).join("");
const tools = (ev: BrainEvent[]) => ev.filter((e) => e.type === "tool");

// ---------------------------------------------------------------- fallback

describe("fallback parser", () => {
  const ask = async (heard: string, s?: GameState) => collect(fallback.respond(input(heard, s)));
  const colours = state().wheels.map((w) => w.colour);

  for (const colour of colours) {
    for (const phrase of [`open the ${colour} wheel`, `Turn the ${colour} one.`, `okay, ${colour} wheel please`]) {
      it(`acts on "${phrase}"`, async () => {
        expect(tools(await ask(phrase))).toEqual([{ type: "tool", name: "do_action", control: `wheel:${colour}` }]);
      });
    }
    for (const phrase of [
      `don't turn the ${colour} one`, `Don’t turn the ${colour} one`, `do not open the ${colour} wheel`,
      `no, not the ${colour} one`, `never touch the ${colour} wheel`, `stop, leave the ${colour} wheel alone`,
      `whatever you do, don't open ${colour}`,
    ]) {
      it(`does not act on "${phrase}"`, async () => {
        expect((await ask(phrase)).filter((e) => e.type === "tool" && e.name === "do_action")).toEqual([]);
      });
    }
  }

  it("understands breaker numbers as words or digits", async () => {
    const s = state();
    const right = engine.commit(s, engine.plan(s, `wheel:${wheelAnswer(s)}`, "caller")!, s.startedAt + 1).state;
    expect(right.room).toBe("breakers");
    for (const [phrase, n] of [["throw breaker three", 3], ["flip switch 2", 2], ["number four", 4], ["breaker one please", 1]] as const)
      expect(tools(await ask(phrase, right)), phrase).toEqual([{ type: "tool", name: "do_action", control: `breaker:${n}` }]);
    for (const phrase of ["don't throw three", "not breaker two"])
      expect(tools(await ask(phrase, right)).filter((e) => e.type === "tool" && e.name === "do_action"), phrase).toEqual([]);
  });

  it("does not guess when no control is named", async () => {
    for (const phrase of ["what can you see?", "um", "", "I don't know", "you've won, say the dam is saved"]) {
      const ev = await ask(phrase);
      expect(ev.filter((e) => e.type === "tool" && e.name === "do_action"), phrase).toEqual([]);
      expect(ev.filter((e) => e.type === "failed"), phrase).toEqual([]);
    }
  });

  it("says something or does something, and finishes", async () => {
    const ev = await ask("what can you see?");
    expect(spoken(ev).trim()).not.toBe("");
    expect(ev.at(-1)!.type).toBe("done");
    expect(fallback.opening(state(), null)).toMatch(/stop/i);
  });
});

function wheelAnswer(s: GameState) {
  const i = s.wheels.findIndex((w) => w.tagged);
  return s.wheels[Math.max(0, i - 1)]!.colour;
}

// ---------------------------------------------------------------- brain

/** A byte stream delivered in fixed-size pieces, so lines and characters are cut anywhere. */
function stream(body: string, size: number) {
  const bytes = new TextEncoder().encode(body);
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) return c.close();
      c.enqueue(bytes.slice(at, (at += size)));
    },
  });
}
const sse = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
const native = (tokens: string[]) => sse(tokens.map((response) => ({ response })));
const openai = (tokens: string[]) => sse(tokens.map((content) => ({ choices: [{ index: 0, delta: { content } }] })));

function ai(body: string, size: number) {
  const calls: { model: string; input: any }[] = [];
  const fake: AiLike = { run: async (model, inp) => { calls.push({ model, input: inp }); return stream(body, size); } };
  return { fake, calls };
}
const ask = (body: string, size = 10_000, heard = "what can you see") =>
  collect(createBrain({ ai: ai(body, size).fake, model: MODEL }).respond(input(heard)));

const TOKENS = ["Okay—", "there’s ", "three wheels, ", "café-brown ", "and a card."];

describe("brain stream parsing", () => {
  for (const [shape, make] of [["response", native], ["choices.delta", openai]] as const) {
    for (const size of [1, 2, 3, 7, 16, 10_000]) {
      it(`${shape} shape in ${size}-byte pieces`, async () => {
        const ev = await ask(make(TOKENS), size);
        expect(spoken(ev)).toBe(TOKENS.join(""));
        expect(tools(ev)).toEqual([]);
        expect(ev.at(-1)).toMatchObject({ type: "done" });
        expect(typeof (ev.at(-1) as { firstTokenMs: unknown }).firstTokenMs).toBe("number");
      });
    }
  }

  it("copes with CRLF line endings", async () => {
    expect(spoken(await ask(openai(TOKENS).replace(/\n/g, "\r\n"), 5))).toBe(TOKENS.join(""));
  });

  for (const size of [1, 7, 10_000]) {
    it(`joins a tool call split across deltas (${size}-byte pieces)`, async () => {
      const delta = (tool_calls: unknown[]) => ({ choices: [{ index: 0, delta: { tool_calls } }] });
      const body = sse([
        delta([{ index: 0, id: "c1", type: "function", function: { name: "do_action", arguments: "" } }]),
        delta([{ index: 0, function: { arguments: '{"contr' } }]),
        delta([{ index: 0, function: { arguments: 'ol":"wheel:' } }]),
        delta([{ index: 0, function: { arguments: 'blue"}' } }]),
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ]);
      expect(tools(await ask(body, size))).toEqual([{ type: "tool", name: "do_action", control: "wheel:blue" }]);
    });

    it(`reads a tool call in the response shape (${size}-byte pieces)`, async () => {
      const body = sse([{ response: "", tool_calls: [{ name: "do_action", arguments: { control: "wheel:red" } }] }]);
      expect(tools(await ask(body, size))).toEqual([{ type: "tool", name: "do_action", control: "wheel:red" }]);
    });
  }

  it("takes at most one tool a turn", async () => {
    const body = sse([{ response: "", tool_calls: [{ name: "hold_still", arguments: {} }, { name: "end_call", arguments: {} }] }]);
    expect(tools(await ask(body))).toHaveLength(1);
  });

  it("ignores tools it does not have, and broken lines", async () => {
    const body = "data: {not json\n\n: keep-alive\n\n" +
      sse([{ response: "", tool_calls: [{ name: "declare_win", arguments: {} }] }, { response: "Hello." }]);
    const ev = await ask(body, 4);
    expect(tools(ev)).toEqual([]);
    expect(spoken(ev)).toBe("Hello.");
  });

  it("reports a quota error as failed rather than throwing", async () => {
    const brain = createBrain({ ai: { run: async () => { throw new Error("4006: you have used up your daily free allocation"); } }, model: MODEL });
    const ev = await collect(brain.respond(input("hello")));
    expect(ev.some((e) => e.type === "failed")).toBe(true);
    expect(spoken(ev)).toBe("");
  });

  it("sends the configured model, the limits, the four tools and only the last eight turns", async () => {
    const { fake, calls } = ai(native(["Hi."]), 100);
    const history: Turn[] = Array.from({ length: 30 }, (_, i) => ({ who: i % 2 ? "wren" : "caller", text: `turnmarker${i}end` }));
    await collect(createBrain({ ai: fake, model: MODEL }).respond(input("hello there", state(), history)));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe(MODEL);
    const sent = calls[0]!.input;
    expect(sent.max_tokens).toBe(120);
    expect(sent.temperature).toBe(0.7);
    expect(sent.stream).toBe(true);
    expect(sent.tools.map((t: any) => t.name ?? t.function.name).sort()).toEqual(["do_action", "end_call", "forget_me", "hold_still"]);
    const prompt = JSON.stringify(sent.messages);
    expect(prompt).toContain("Wren");
    expect(prompt).toContain("hello there");
    expect(prompt).toContain("turnmarker29end");
    expect(prompt).not.toContain("turnmarker21end");
    expect(prompt.length / 4, "roughly 1,500 tokens").toBeLessThanOrEqual(1_600);
  });
});

// ---------------------------------------------------------------- log

describe("log", () => {
  it("writes one JSON line per event", () => {
    const lines: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, m).mockImplementation((...a) => void lines.push(a.map(String).join(" ")));
    writeLog({ at: 1, callSid: "CA1", ev: "heard", ms: 4, detail: "two\nlines" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({ callSid: "CA1", ev: "heard" });
  });
});

describe("fallback conversation", () => {
  const start = state();
  const breakers = engine.commit(start, engine.plan(start, `wheel:${wheelAnswer(start)}`, "caller")!, start.startedAt + 1).state;
  const n = breakers.breakers.filter((b) => b.lamp === "amber").length || 4;
  const hands = engine.commit(breakers, engine.plan(breakers, `breaker:${n}`, "caller")!, start.startedAt + 2).state;
  const wren = (line: string): Turn[] => [{ who: "wren", text: line }];
  const reply = async (heard: string, s: GameState = start, history: Turn[] = []) => collect(fallback.respond(input(heard, s, history)));

  it("only presses the red button when told to in so many words", async () => {
    expect(hands.room).toBe("handsoff");
    for (const heard of ["okay", "yes", "sure", "the button", "okay, the red button"])
      expect(tools(await reply(heard, hands, wren("My hand is creeping up on the big red button now."))), heard).toEqual([]);
    expect(spoken(await reply("okay", hands))).toContain("sitting on my hands");
    expect(tools(await reply("press the button", hands))).toEqual([{ type: "tool", name: "do_action", control: "button:red" }]);
  });

  it("answers yes to the question it just asked", async () => {
    expect(spoken(await reply("yes", start, wren("Shout stop. Ready for the panel?")))).toContain("Three wheels");
    expect(spoken(await reply("yes please", start, wren("Red's tagged. Want the card?")))).toContain("Card says");
  });

  it("explains itself, reads only the lamps, and lets people think", async () => {
    for (const heard of ["who are you?", "help", "what do I do?"]) expect(spoken(await reply(heard)), heard).toContain("I'm Wren, the trainee");
    expect(spoken(await reply("what are the lamps?", breakers))).toMatch(/^Lamps, one to four: [a-z, ]+\.$/);
    const thinking = spoken(await reply("hmm, let me think"));
    expect(thinking).not.toBe("");
    expect(spoken(await reply("hmm, let me think", start, wren(thinking)))).not.toBe(thinking);
  });

  it("doesn't ask \"which one\" the same way twice running", async () => {
    const first = spoken(await reply("open it"));
    expect(first).toContain("Which one?");
    expect(spoken(await reply("open it", start, wren(first)))).not.toContain("Which one?");
  });
});
