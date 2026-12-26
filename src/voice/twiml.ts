const HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const NOTICE = "This is a game. Wren is an AI character, and this call is transcribed.";
const HINTS = "stop, wait, don't touch, wheel, switch, button, lamps, card, amber, red, blue, green, Wren";

export function answerTwiml(o: { host: string; callSid: string; voice: string; relayToken: string }): string {
  const attributes: Record<string, string> = {
    url: `wss://${o.host}/relay/${o.callSid}`,
    ttsProvider: "ElevenLabs",
    voice: o.voice,
    turnDetection: "true",
    turnMinSilence: "300",
    interruptible: "any",
    interruptSensitivity: "high",
    ignoreBackchannel: "true",
    echoPromptFiltering: "true",
    dtmfDetection: "true",
    reportInputDuringAgentSpeech: "dtmf",
    applicationReconnect: "true",
    events: "speaker-events tokens-played",
    hints: HINTS,
  };
  const list = Object.entries(attributes).map(([name, value]) => `${name}="${escapeXml(value)}"`).join(" ");
  return `${HEAD}<Response>${say(NOTICE)}` +
    `<Connect action="/voice/ended"><ConversationRelay ${list}>` +
    `<Parameter name="relayToken" value="${escapeXml(o.relayToken)}"/>` +
    `</ConversationRelay></Connect></Response>`;
}

export function sayAndHangUp(sentence: string): string {
  return `${HEAD}<Response>${say(sentence)}<Hangup/></Response>`;
}

/** Turns a call away without answering it. Twilio doesn't charge for a rejected call. */
export function reject(reason: "busy" | "rejected"): string {
  return `${HEAD}<Response><Reject reason="${reason}"/></Response>`;
}

const say = (sentence: string) => `<Say language="en-GB">${escapeXml(sentence)}</Say>`;

export function hangUp(): string {
  return `${HEAD}<Response><Hangup/></Response>`;
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

function escapeXml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")   // not allowed in XML at all
    .replace(/[&<>"']/g, (c) => ENTITIES[c]!);
}
