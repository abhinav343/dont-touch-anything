# Don't Touch Anything

A phone game about shouting stop in time.

A nervous trainee called Wren picks up the phone. It is Wren's first night alone in the control room of a small dam, the water is rising, and Wren thinks you're the engineer. Wren can see the panel. You can't. Wren describes it, you decide, and Wren does it while telling you.

Wren also panics and reaches for the wrong thing. If you shout "stop" before the hand gets there, it didn't happen. If you were too slow, it did. If it was close, Wren tells you how many words you had to spare.

There are three rooms: coloured wheels, numbered switches with lamps, and finally a big red button that nobody must touch for twenty seconds. A call ends with the dam saved, the car park flooded, or the night running out. Nobody gets hurt.

The game is finished and tested against a simulated phone line. I haven't put it on a real Twilio number yet, so there is nothing to ring for now.

## Who it's for

Anyone who wants a five-minute game with no app to install and nothing they have to look at. The panel is different each time, and Wren remembers how you did last time.

Two games are close to this one. [Keep Talking and Nobody Explodes](https://keeptalkinggame.com/) has one player who can see and another who knows what to do, and Whispers from the Star has you guide an AI character by voice. This one is a plain phone call, and the moment you interrupt decides what happened.

## How a call works

The game has a web page. Press Call Wren there and talk from your browser, or ring the US number shown under the button. The page also shows the live transcript and the water level.

```mermaid
sequenceDiagram
  participant P as Caller (phone or browser)
  participant T as Twilio
  participant W as Worker
  participant R as Call room (Durable Object)
  participant M as Workers AI
  P->>T: calls
  T->>W: POST /voice (signed)
  W-->>T: short notice, then Conversation Relay
  T->>R: WebSocket, one per call
  R-->>T: Wren's opening line
  P->>T: "what can you see?"
  T->>R: what was said, as text
  R->>M: game state and recent turns
  M-->>R: words, or one tool call
  R-->>T: text for Wren to speak
  P->>T: "STOP!"
  T->>R: interrupt, with the words already heard
  R->>R: was the commit phrase among them?
```

Every action is spoken as a lead-in followed by a short commit phrase, such as "there, it's turned". Cut Wren off before you hear that phrase and nothing changes. Hear it, and it's done.

The rules live in ordinary code. The model only does the talking and can ask for one of four things (operate a control, hold still, end the call, forget me). It can't change the water, the panel or the ending. It can read the same card you hear, but it is never told which control is right. "Stop", "wait", "no", "don't" and "hands off" are handled without calling the model at all. If the model is slow or unavailable, a small rule-based parser takes over.

On a keypad, `#` means stop, `*` repeats the last line and `0` hangs up.

## How Twilio powers it

[Conversation Relay](https://www.twilio.com/docs/voice/conversationrelay) does the speech recognition and speech synthesis, so my server only ever sends and receives text over a WebSocket.

The game depends on one field. When the caller talks over Wren, Conversation Relay sends an `interrupt` message with `utteranceUntilInterrupt`, the words that had been played up to that point. Usually barge-in just stops the audio. Here the server checks whether the commit phrase is in those words, and that decides whether the hand reached the wheel. If the caller doesn't interrupt, the action goes through when Wren finishes speaking, with a timer as a backstop. I ask Twilio to ignore "yeah" and "uh-huh", so that agreeing doesn't cancel anything.

The browser call uses the Twilio Voice JavaScript SDK. It connects to a TwiML app that points at the same `/voice` route as the phone number, so both kinds of call play the same game.

## Running the tests

You need Node 22.13 or newer.

```
npm install
npm test
```

The tests run offline. A fake Conversation Relay plays whole calls against a fake clock, works out how much of each line has been heard, and interrupts at chosen words. No Twilio or Cloudflare account is needed. `npm run types` checks the TypeScript.

## Running it locally

You need Node 22.13 or newer, [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), a Cloudflare account, and a Twilio account that has been upgraded, because Conversation Relay isn't available on a trial.

1. In the Twilio console, accept the AI features addendum, buy or pick a phone number, and create an API key and a TwiML app.
2. In one terminal, open a tunnel. It prints a host name ending in `trycloudflare.com`.

   ```
   cloudflared tunnel --url http://localhost:8787
   ```

3. Copy `.env.example` to `.dev.vars` and fill it in. `PUBLIC_HOST` is the tunnel's host name, without `https://`.
4. In a second terminal, start the server. Workers AI has no local version, so `wrangler` will ask you to sign in to Cloudflare, and replies count against your daily allocation.

   ```
   npm run dev
   ```

5. Point both the TwiML app and the phone number at `https://<your tunnel host>/voice`, with HTTP POST.
6. Open the tunnel's address in a browser, not `localhost`. The page only hands out calling tokens on `PUBLIC_HOST`.

The tunnel's name changes each time you start it, so steps 3 and 5 have to be repeated.

## Deploying

It runs on Cloudflare Workers with Durable Objects. Deploy once to get a host name:

```
npx wrangler login
npx wrangler deploy
```

Then set the nine secrets. `PUBLIC_HOST` is the `workers.dev` host name that the deploy printed. The line stays closed until they are all there.

```
npx wrangler secret put PUBLIC_HOST
npx wrangler secret put APP_SECRET
npx wrangler secret put TTS_VOICE
npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put TWILIO_API_KEY_SID
npx wrangler secret put TWILIO_API_KEY_SECRET
npx wrangler secret put TWILIO_TWIML_APP_SID
npx wrangler secret put TWILIO_PHONE_NUMBER
```

Last, point the phone number and the TwiML app at `https://<your host>/voice`.

## Configuration

| Name | What it is |
|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Account credentials; the token checks webhook signatures |
| `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | Sign browser calling tokens |
| `TWILIO_TWIML_APP_SID` | The app browser calls connect to |
| `TWILIO_PHONE_NUMBER` | The number shown on the page |
| `PUBLIC_HOST` | Host name Twilio reaches the server on |
| `APP_SECRET` | Long random string for tokens and for hashing caller ids |
| `TTS_VOICE` | ElevenLabs voice id for Wren, from the list of voices Twilio supports for Conversation Relay. It comes from Twilio, so no ElevenLabs account is needed |
| `MODEL` | Workers AI model |
| `BUDGET_USD` | Spending cap for calls |
| `LINE_OPEN` | `false` closes the line |

## Cost guards

A public phone number can cost money, so the limits are strict. The server counts an estimated $0.08 a minute, reserves six minutes when a call starts, and closes the line at `BUDGET_USD`. It spends at most $5 of that on any one day. It takes two calls at once, and no call lasts longer than six minutes. One phone number or browser gets six calls a day, one network gets twelve browser calls a day, and one network can ask for five browser tokens an hour. When the line is busy or closed, the call is rejected before it is answered, which Twilio doesn't charge for. There is no outbound dialling. Browser tokens last ten minutes and can only reach this game. On Cloudflare's free plan, the server and the model stop at their limits instead of billing.

The $0.08 is my own estimate for the guard, so set a usage alert in Twilio as well.

## What is stored, and for how long

The game state and transcript of a call are kept for 24 hours and then deleted. So that Wren can remember you, the number of calls, the last ending and the last mistake are kept for 60 days under a keyed hash of your phone number, or of a random id held in your browser. To enforce the limits, the times of recent calls and token requests are also held against hashes of the caller and the network address, and cleared by a daily tidy-up once they no longer count. Raw phone numbers are not stored or logged. You can ask Wren to forget what they remember about you.

No audio is recorded by the game. The call is transcribed by Twilio and its speech providers, and Twilio and Cloudflare keep their own records under their own terms.

## Known limits

- The stop rule is only as accurate as Twilio's report of what was heard. A very close call may go the other way from how it sounded.
- Speech recognition can mishear, especially on speakerphones or in noisy rooms. That's what the `#` key is for.
- English only.
- There are only three rooms, so a regular caller will learn the rules. The layout changes, the logic doesn't.
- When the free model allocation runs out for the day, Wren carries on with the rule-based parser and understands much less.
- Wren is an AI character in a game, not a source of help. In a real emergency, ring your local emergency number.

## Licence

MIT. The Twilio Voice SDK in `public/vendor` is under the Apache License 2.0, included next to it.
