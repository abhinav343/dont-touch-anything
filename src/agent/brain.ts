import type { AiLike, Brain, BrainEvent, GameState } from "../contracts.ts";
import { engine } from "../game/engine.ts";
import { openingLine, whichOne } from "./lines.ts";
import { buildMessages, TOOLS } from "./prompt.ts";

const SPOKEN_TOKENS = 120;
const THINKING_ROOM = 200;

/**
 * Thinking out loud costs seconds, so it is turned down as far as each model allows.
 * GLM can switch it off. gpt-oss can't: "low" is its floor, and the thinking is counted in
 * max_tokens, so it gets extra room or the reply could come back empty.
 */
function modelOptions(model: string): Record<string, unknown> {
  if (model.includes("gpt-oss")) return { reasoning_effort: "low", max_tokens: SPOKEN_TOKENS + THINKING_ROOM };
  if (model.includes("/glm-")) return { chat_template_kwargs: { enable_thinking: false }, max_tokens: SPOKEN_TOKENS };
  return { max_tokens: SPOKEN_TOKENS };
}

type Json = Record<string, unknown>;
const isObject = (x: unknown): x is Json => typeof x === "object" && x !== null && !Array.isArray(x);

interface Call { name: string; args: string }
type Piece = { text: string } | { call: { slot: number; name: string; args: string } };

const asText = (x: unknown): string =>
  typeof x === "string" ? x : typeof x === "number" ? String(x) : "";   // bare numbers do turn up as numbers

function callPieces(list: unknown): Piece[] {
  if (!Array.isArray(list)) return [];
  return list.filter(isObject).map((c, i) => {
    const f = isObject(c.function) ? c.function : c;
    const args = f.arguments ?? f.parameters;
    return { call: {
      slot: typeof c.index === "number" ? c.index : i,
      name: asText(f.name),
      args: isObject(args) ? JSON.stringify(args) : asText(args),
    } };
  });
}

/** Reads one event of either shape. Reasoning fields are never looked at, so they can't be spoken. */
function readEvent(x: unknown): Piece[] {
  if (!isObject(x)) return [];
  const error = x.error ?? (Array.isArray(x.errors) && x.errors.length ? x.errors[0] : null);
  if (error) throw new Error(isObject(error) ? asText(error.message) || JSON.stringify(error) : String(error));
  if (Array.isArray(x.choices) && x.choices.length) {
    const c: unknown = x.choices[0];
    if (!isObject(c)) return [];
    const d = isObject(c.delta) ? c.delta : isObject(c.message) ? c.message : null;
    return d ? [{ text: asText(d.content) }, ...callPieces(d.tool_calls)] : [];
  }
  return [{ text: asText(x.response) }, ...callPieces(x.tool_calls)];
}

/** Server-sent events to objects, whatever the chunk boundaries. Ends at [DONE] or end of stream. */
class Events {
  private decoder = new TextDecoder();
  private buffer = "";
  private pending = "";
  private failing = false;
  finished = false;

  push(chunk: unknown): unknown[] {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk as Uint8Array, { stream: true });
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop()!;
    return this.read(lines);
  }

  flush(): unknown[] {
    const rest = this.buffer + this.decoder.decode();
    this.buffer = "";
    return this.read([rest]);
  }

  private read(lines: string[]): unknown[] {
    const out: unknown[] = [];
    for (const raw of lines) {
      if (this.finished) break;
      const line = raw.replace(/\r$/, "");
      if (!line) { this.pending = ""; this.failing = false; continue; }
      if (/^event:\s*error/.test(line)) { this.failing = true; continue; }
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") { this.finished = true; break; }
      this.pending += data;
      let parsed: unknown;
      try {
        parsed = JSON.parse(this.pending);
      } catch {
        if (this.failing) throw new Error(this.pending);
        continue;                                  // an event may span several data lines
      }
      this.pending = "";
      if (this.failing) throw new Error(isObject(parsed) ? asText(parsed.message) || JSON.stringify(parsed) : String(parsed));
      out.push(parsed);
    }
    return out;
  }
}

/**
 * Keeps things that aren't speech out of the voice: thinking or tool calls that leak into the
 * text as tags, a tool call written out as JSON, and stray markup.
 */
class Speech {
  private held = "";
  private skipping: string | null = null;
  private started = false;

  push(text: string): string {
    this.held += text;
    if (!this.started) {
      const first = this.held.trimStart();
      if (!first || first.startsWith("{")) return "";
    }
    let out = "";
    while (this.held) {
      if (this.skipping) {
        const close = this.held.indexOf(this.skipping);
        if (close < 0) { this.held = this.held.slice(-(this.skipping.length - 1)); break; }
        this.held = this.held.slice(close + this.skipping.length);
        this.skipping = null;
        continue;
      }
      const open = this.held.indexOf("<");
      if (open < 0) { out += this.held; this.held = ""; break; }
      out += this.held.slice(0, open);
      this.held = this.held.slice(open);
      const tag = /^<(\/?)([\w|]*)>/.exec(this.held);
      if (tag) {
        this.held = this.held.slice(tag[0].length);
        if (!tag[1] && /^(think|tool_call)$/.test(tag[2]!)) this.skipping = `</${tag[2]}>`;
      } else if (/^<\/?[\w|]{0,24}$/.test(this.held)) {
        break;                                     // might still become a tag
      } else {
        this.held = this.held.slice(1);
      }
    }
    out = out.replace(/[*_#`~|{}[\]]/g, "").replace(/\s+/g, " ").replace(/\p{Extended_Pictographic}/gu, "");
    if (!this.started) out = out.trimStart();
    if (out) this.started = true;
    return out;
  }

  /** A whole reply that was only a tool call written as text. */
  leftoverCall(): Call | null {
    if (this.started) return null;
    try {
      const x: unknown = JSON.parse(this.held);
      const c = callPieces([x])[0];
      return c && "call" in c && c.call.name ? c.call : null;
    } catch {
      return null;
    }
  }
}

type Verdict = BrainEvent | "ask" | null;            // null: not complete, or not a tool we have

function judge(c: Call, s: GameState, final: boolean): Verdict {
  let args: unknown = null;
  try { args = JSON.parse(c.args || "null"); } catch { /* still arriving, or broken */ }
  switch (c.name) {
    case "hold_still": case "end_call": case "forget_me":
      return final || isObject(args) ? { type: "tool", name: c.name } : null;
    case "do_action": {
      const said = isObject(args) ? asText(args.control).trim().toLowerCase() : "";
      if (!said) return final ? "ask" : null;
      // The id, its label, or the part after the colon. All are exact, so nothing is guessed.
      const hit = engine.controls(s).find((k) => k.id === said || k.label === said || k.id.split(":")[1] === said);
      return hit ? { type: "tool", name: "do_action", control: hit.id } : "ask";
    }
    default:
      return null;
  }
}

function reasonFor(e: unknown): string {
  const text = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 160);
  return /neurons|allocation|quota|\b(3036|4006)\b/i.test(text) ? `quota: ${text}` : text || "unknown error";
}

export function createBrain(o: { ai: AiLike; model: string }): Brain {
  return {
    opening: openingLine,

    async *respond(i): AsyncGenerator<BrainEvent> {
      const started = Date.now();
      let firstTokenMs: number | null = null;
      const mark = () => { firstTokenMs ??= Date.now() - started; };
      let reader: ReadableStreamDefaultReader<unknown> | null = null;
      let ended = false;

      let onAbort = () => {};
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("aborted"));
        i.signal.addEventListener("abort", onAbort, { once: true });
      });
      aborted.catch(() => {});

      const speech = new Speech();
      const events = new Events();
      const calls: Call[] = [];
      let spoke = false;

      try {
        if (i.signal.aborted) throw new Error("aborted");
        const running = Promise.resolve(o.ai.run(o.model, {
          messages: buildMessages(i), tools: TOOLS, stream: true, temperature: 0.7, ...modelOptions(o.model),
        }, { signal: i.signal, extraHeaders: { "x-session-affinity": i.callSid } }));
        // If the caller cut in first, a stream that turns up later still has to be shut.
        running.then((r) => { if (ended && r instanceof ReadableStream) r.cancel().catch(() => {}); }, () => {});
        const result = await Promise.race([running, aborted]);
        const body = result instanceof Response ? result.body : result;
        if (body instanceof ReadableStream) reader = (body as ReadableStream<unknown>).getReader();

        let verdict: Verdict = null;
        let more = true;
        while (more && !verdict) {
          let batch: unknown[];
          if (reader) {
            const { done, value } = await Promise.race([reader.read(), aborted]);
            batch = done ? events.flush() : events.push(value);
            more = !done && !events.finished;
          } else {
            batch = [body];                        // a model that ignored "stream"
            more = false;
          }
          for (const piece of batch.flatMap(readEvent)) {
            if ("text" in piece) {
              const token = speech.push(piece.text);
              if (!token) continue;
              mark();
              spoke = true;
              yield { type: "text", token };
              if (i.signal.aborted) throw new Error("aborted");
            } else {
              const { slot, name, args } = piece.call;
              const c = (calls[slot] ??= { name: "", args: "" });
              if (name !== c.name) c.name += name;   // some servers repeat the name, some split it
              c.args += args;
            }
          }
          const first = calls.find(Boolean);
          if (first) verdict = judge(first, i.state, false);
        }

        if (!verdict) {
          const c = calls.find(Boolean) ?? speech.leftoverCall();
          if (c) verdict = judge(c, i.state, true);
        }
        if (verdict === "ask") {
          mark();
          yield { type: "text", token: (spoke ? " " : "") + whichOne(i.state) };
        } else if (verdict) {
          mark();
          yield verdict;
        } else if (!spoke) {
          throw new Error("empty reply");
        }
        if (i.signal.aborted) throw new Error("aborted");
        yield { type: "done", ms: Date.now() - started, firstTokenMs };
      } catch (e) {
        yield { type: "failed", reason: i.signal.aborted ? "aborted" : reasonFor(e) };
      } finally {
        ended = true;
        i.signal.removeEventListener("abort", onAbort);
        reader?.cancel().catch(() => {});
      }
    },
  };
}
