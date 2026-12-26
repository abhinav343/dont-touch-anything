import type { RelayIn, RelayOut } from "../contracts";

const MAX_LENGTH = 64 * 1024;

/** Reads one message from Twilio. Anything malformed or of an unknown type gives null. */
export function parseRelay(raw: string): RelayIn | null {
  if (typeof raw !== "string" || raw.length > MAX_LENGTH) return null;
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!isObject(m)) return null;

  switch (m.type) {
    case "setup": {
      if (typeof m.callSid !== "string" || !m.callSid) return null;
      const out: RelayIn = {
        type: "setup", sessionId: text(m.sessionId), callSid: m.callSid, from: text(m.from), to: text(m.to),
      };
      if (m.connectionType === "initial" || m.connectionType === "reconnect") out.connectionType = m.connectionType;
      if (typeof m.reconnectAttempt === "number") out.reconnectAttempt = m.reconnectAttempt;
      if (isObject(m.customParameters)) {
        out.customParameters = Object.fromEntries(
          Object.entries(m.customParameters).filter((e): e is [string, string] => typeof e[1] === "string"),
        );
      }
      return out;
    }
    case "prompt": {
      if (typeof m.voicePrompt !== "string") return null;
      const out: RelayIn = { type: "prompt", voicePrompt: m.voicePrompt, last: m.last === true };
      if (typeof m.lang === "string") out.lang = m.lang;
      return out;
    }
    case "interrupt": {
      if (typeof m.utteranceUntilInterrupt !== "string") return null;
      const ms = Number(m.durationUntilInterruptMs);
      return {
        type: "interrupt", utteranceUntilInterrupt: m.utteranceUntilInterrupt,
        durationUntilInterruptMs: Number.isFinite(ms) ? ms : 0,
      };
    }
    case "dtmf":
      return typeof m.digit === "string" && /^[0-9*#]$/.test(m.digit) ? { type: "dtmf", digit: m.digit } : null;
    case "info":
      return typeof m.name === "string" ? { type: "info", name: m.name, value: m.value } : null;
    case "error":
      return { type: "error", description: text(m.description) };
    default:
      return null;
  }
}

/** Writes only documented fields: Twilio rejects a message that has any other, or an empty token. */
export function relayText(m: RelayOut): string | null {
  if (m.type === "end") {
    return JSON.stringify(m.handoffData === undefined ? { type: "end" } : { type: "end", handoffData: m.handoffData });
  }
  if (!m.token) return null;
  const out: Record<string, unknown> = { type: "text", token: m.token, last: m.last };
  if (m.interruptible !== undefined) out.interruptible = m.interruptible;
  if (m.preemptible !== undefined) out.preemptible = m.preemptible;
  return JSON.stringify(out);
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function text(x: unknown): string {
  return typeof x === "string" ? x : "";
}
