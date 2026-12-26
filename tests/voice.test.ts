/// <reference types="node" />
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/contracts.ts";
import { parseRelay } from "../src/voice/relay.ts";
import { sign, verify } from "../src/voice/signature.ts";
import { browserToken, hmacHex, networkOf } from "../src/voice/token.ts";
import { answerTwiml, sayAndHangUp } from "../src/voice/twiml.ts";

describe("X-Twilio-Signature", () => {
  // The worked example on https://www.twilio.com/docs/usage/security (read 26 December 2026).
  const docs = {
    token: "12345",
    url: "https://example.com/myapp.php?foo=1&bar=2",
    params: { Digits: "1234", To: "+18005551212", From: "+14158675310", Caller: "+14158675310", CallSid: "CA1234567890ABCDE" },
    signature: "L/OH5YylLD5NRKLltdqwSvS0BnU=",
  };
  // The one in Twilio's helper libraries (twilio-python, tests/unit/test_request_validator.py).
  const lib = {
    token: "12345",
    url: "https://mycompany.com/myapp.php?foo=1&bar=2",
    params: { CallSid: "CA1234567890ABCDE", Digits: "1234", From: "+14158675309", To: "+18005551212", Caller: "+14158675309" },
    signature: "RSOYDt4T1cUTdK1PDd93/VVr8B8=",
  };

  for (const [name, ex] of [["documentation", docs], ["helper library", lib]] as const) {
    it(`matches Twilio's ${name} example`, async () => {
      expect(await sign(ex.token, ex.url, ex.params)).toBe(ex.signature);
      expect(await verify(ex.token, [ex.url], ex.params, ex.signature)).toBe(true);
    });
  }

  it("rejects anything that has been changed or is missing", async () => {
    const { token, url, params, signature } = docs;
    expect(await verify(token, [url], params, null)).toBe(false);
    expect(await verify(token, [url], params, "")).toBe(false);
    expect(await verify(token, [url], params, "not base64 !!")).toBe(false);
    expect(await verify(token, [url], params, signature.slice(0, -4))).toBe(false);
    expect(await verify("12346", [url], params, signature)).toBe(false);
    expect(await verify(token, [url + "x"], params, signature)).toBe(false);
    expect(await verify(token, [url], { ...params, Digits: "1235" }, signature)).toBe(false);
    expect(await verify(token, [url], { ...params, Extra: "" }, signature)).toBe(false);
    expect(await verify(token, [], params, signature)).toBe(false);
  });

  it("accepts either form of a WebSocket URL", async () => {
    const urls = ["wss://game.example/relay/CA1", "https://game.example/relay/CA1"];
    for (const signed of urls) {
      const given = createHmac("sha1", "tok").update(signed).digest("base64");
      expect(await verify("tok", urls, {}, given)).toBe(true);
    }
  });
});

describe("parseRelay", () => {
  const good = [
    { type: "setup", sessionId: "VX1", callSid: "CA1", from: "+15005550001", to: "+15005550006", customParameters: { relayToken: "ab" } },
    { type: "prompt", voicePrompt: "stop!", lang: "en-GB", last: true },
    { type: "interrupt", utteranceUntilInterrupt: "Okay, hand's on the", durationUntilInterruptMs: 460 },
    { type: "dtmf", digit: "#" },
    { type: "info", name: "agentSpeaking", value: "off" },
    { type: "error", description: "Invalid message received" },
  ];
  for (const m of good) {
    it(`reads ${m.type}`, () => expect(parseRelay(JSON.stringify(m))).toMatchObject(m));
  }

  const bad: [string, string][] = [
    ["empty", ""], ["not JSON", "stop"], ["truncated", '{"type":"prompt","voicePrompt":"st'],
    ["null", "null"], ["array", "[]"], ["number", "42"], ["string", '"prompt"'], ["no type", "{}"],
    ["numeric type", '{"type":1}'], ["unknown type", '{"type":"launch"}'], ["prototype name", '{"type":"__proto__"}'],
    ["prompt without words", '{"type":"prompt","last":true}'],
    ["prompt with a number", '{"type":"prompt","voicePrompt":7,"last":true}'],
    ["interrupt without text", '{"type":"interrupt","durationUntilInterruptMs":1}'],
    ["interrupt with null", '{"type":"interrupt","utteranceUntilInterrupt":null,"durationUntilInterruptMs":1}'],
    ["dtmf without digit", '{"type":"dtmf"}'],
    ["setup without callSid", '{"type":"setup","sessionId":"VX1"}'],
  ];
  for (const [name, raw] of bad) {
    it(`returns null for ${name}`, () => expect(parseRelay(raw)).toBeNull());
  }
});

/** Tags must balance; enough to catch unescaped text. */
function wellFormed(xml: string) {
  const open: string[] = [];
  const body = xml.replace(/<\?xml[^>]*\?>/, "");
  const rest = body.replace(/<(\/?)([A-Za-z]+)((?:\s+[\w-]+="[^"<]*")*)\s*(\/?)>/g, (_m, close, name, _attrs, self) => {
    if (close) expect(open.pop()).toBe(name);
    else if (!self) open.push(name);
    return "";
  });
  expect(open).toEqual([]);
  expect(rest).not.toMatch(/[<>]/);
  expect(xml.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, "")).not.toContain("&");
}
const attr = (xml: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(xml)?.[1];

describe("TwiML", () => {
  const xml = answerTwiml({ host: "game.example", callSid: "CA123", voice: "voice-1", relayToken: "abc123" });

  it("says the notice, then connects Conversation Relay", () => {
    wellFormed(xml);
    expect(xml).toMatch(/This is a game\. Wren is an AI character, and this call is transcribed\./);
    expect(xml.indexOf("<Say")).toBeLessThan(xml.indexOf("<ConversationRelay"));
    expect(xml).toMatch(/<Connect action="(https:\/\/game\.example)?\/voice\/ended"/);
  });

  it("sets every attribute in the architecture's table", () => {
    const relay = /<ConversationRelay[^>]*>/.exec(xml)![0];
    const want: Record<string, string> = {
      url: "wss://game.example/relay/CA123", ttsProvider: "ElevenLabs", voice: "voice-1", turnDetection: "true",
      turnMinSilence: "300", interruptible: "any", interruptSensitivity: "high", ignoreBackchannel: "true",
      echoPromptFiltering: "true", dtmfDetection: "true", reportInputDuringAgentSpeech: "dtmf", applicationReconnect: "true", events: "speaker-events tokens-played",
    };
    for (const [name, value] of Object.entries(want)) expect(attr(relay, name), name).toBe(value);
    const hints = attr(relay, "hints")!.replace(/&apos;|&#39;/g, "'").toLowerCase();
    for (const h of ["stop", "wait", "don't touch", "wheel", "switch", "button", "amber", "red", "blue", "green", "wren"])
      expect(hints).toContain(h);
    expect(xml).not.toContain("welcomeGreeting");
    expect(xml).toMatch(/<Parameter name="relayToken" value="abc123"\s*\/>/);
  });

  it("escapes everything it is given", () => {
    const evil = answerTwiml({ host: "game.example", callSid: "CA1", voice: 'v"><Dial>1</Dial>', relayToken: "a&b<c>\"d" });
    wellFormed(evil);
    expect(evil).not.toContain("<Dial>");
    const say = sayAndHangUp(`Busy & "full" </Say><Dial>+1</Dial> isn't it`);
    wellFormed(say);
    expect(say).not.toContain("<Dial>");
    expect(say).toContain("&amp;");
    expect(say).toContain("&lt;/Say&gt;");
    expect(say).toContain("<Hangup");
    expect(say).not.toContain("ConversationRelay");
  });
});

describe("tokens", () => {
  it("hmacHex is HMAC-SHA256 or HMAC-SHA1 in lower-case hex", async () => {
    const got = await hmacHex("secret", "CA123");
    expect(["sha256", "sha1"].map((a) => createHmac(a, "secret").update("CA123").digest("hex"))).toContain(got);
    expect(await hmacHex("other", "CA123")).not.toBe(got);
  });

  it("browser tokens last ten minutes and can only dial this TwiML app", async () => {
    const env = { TWILIO_ACCOUNT_SID: "ACtest", TWILIO_API_KEY_SID: "SKtest", TWILIO_API_KEY_SECRET: "test-secret", TWILIO_TWIML_APP_SID: "APtest" } as Env;
    const [h, p, sig] = (await browserToken(env, "who-1")).split(".") as [string, string, string];
    const dec = (x: string) => JSON.parse(Buffer.from(x, "base64url").toString());
    expect(dec(h)).toMatchObject({ alg: "HS256", typ: "JWT", cty: "twilio-fpa;v=1" });
    expect(sig).toBe(createHmac("sha256", "test-secret").update(`${h}.${p}`).digest("base64url"));
    const claims = dec(p);
    expect(claims).toMatchObject({ iss: "SKtest", sub: "ACtest" });
    expect(claims.grants.identity).toBe("who-1");
    expect(claims.grants.voice.outgoing.application_sid).toBe("APtest");
    expect(claims.grants.voice.incoming?.allow ?? false).toBe(false);
    expect(Object.keys(claims.grants).sort()).toEqual(["identity", "voice"]);
    const now = Date.now() / 1000;
    expect(claims.exp - now).toBeGreaterThan(540);
    expect(claims.exp - now).toBeLessThanOrEqual(601);
  });
});

describe("networks", () => {
  it("counts an IPv6 /64 as one network and an IPv4 address as itself", () => {
    expect(networkOf("203.0.113.5")).toBe("203.0.113.5");
    expect(networkOf("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(networkOf("2001:db8:1:2:aaaa::1")).toBe(networkOf("2001:0db8:0001:0002:bbbb:cccc:dddd:eeee"));
    expect(networkOf("2001:db8:1:2::1")).not.toBe(networkOf("2001:db8:1:3::1"));
  });
});
