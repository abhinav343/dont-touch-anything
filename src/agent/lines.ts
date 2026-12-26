import type { ControlId, Ending, GameState, LineKey, Memory, PickLine, Room } from "../contracts.ts";

// Everything here is read aloud by a speech engine: words only, no digits and no symbols.
// Speech runs at roughly thirteen characters a second.

type Pool = readonly string[];

/** Picks a variant from the call's own numbers, so a replayed call says the same things. */
export function choose(pool: Pool, ...from: number[]): string {
  let h = 2166136261;
  for (const n of from) h = Math.imul(h ^ (n | 0), 16777619);
  h ^= h >>> 15;
  return pool[(h >>> 0) % pool.length]!;
}

/** Takes the lines in turn from wherever the seed starts, so none repeats until the pool has run out. */
function inTurn(pool: Pool, n: number): string {
  return pool[(((Math.trunc(n) || 0) % pool.length) + pool.length) % pool.length]!;
}

const SMALL = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

export function inWords(n: number): string {
  const x = Math.max(0, Math.min(100, Math.round(n)));
  if (x === 100) return "a hundred";
  if (x < 20) return SMALL[x]!;
  return x % 10 ? `${TENS[Math.floor(x / 10)]} ${SMALL[x % 10]}` : TENS[x / 10]!;
}

function list(words: string[], join = "and"): string {
  return words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} ${join} ${words[words.length - 1]}`;
}

/** "wheel:blue" is "the blue wheel". Null for anything that isn't a real control. */
export function nameOf(id: ControlId): string | null {
  const [kind, which = ""] = id.split(":");
  if (kind === "wheel" && /^[a-z]+$/.test(which)) return `the ${which} wheel`;
  if (kind === "breaker" && /^[1-4]$/.test(which)) return `switch ${inWords(Number(which))}`;
  if (id === "button:red") return "the big red button";
  return null;
}

// What Wren can see

export function cardText(room: Room): string {
  switch (room) {
    case "wheels": return "Card says, open the one just left of the tag. If the tag's far left, open the tagged one.";
    case "breakers": return "Card says, count the ambers, throw that number. No ambers, throw four.";
    case "handsoff": return "Card says, let the pressure settle. Touch nothing for twenty seconds.";
    case "done": return "There's no card left. We're finished.";
  }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function lampLine(s: GameState): string {
  return `Lamps, one to four: ${s.breakers.map((b) => b.lamp).join(", ")}.`;
}

export function describe(s: GameState): string {
  switch (s.room) {
    case "wheels": {
      const tagged = s.wheels.find((w) => w.tagged)?.colour ?? "";
      return `Three wheels, left to right: ${s.wheels.map((w) => w.colour).join(", ")}. ${capital(tagged)}'s tagged. Want the card?`;
    }
    case "breakers":
      return `Four switches. ${lampLine(s)} ${cardText("breakers")}`;
    case "handsoff":
      return `One big red button, all on its own. ${cardText("handsoff")}`;
    case "done":
      return "The panel's gone dark. Nothing left to press.";
  }
}

export function waterLine(s: GameState): string {
  const at = inWords(s.water);
  if (s.water >= 85) return `Water's at ${at}. It floods at a hundred, and I can't swim well enough for this job.`;
  if (s.water >= 70) return `Water's at ${at}, and a hundred's a flood. I've put my bag on a chair.`;
  return `Water's at ${at}. A hundred's a flood, so we're fine. Sort of fine.`;
}

// Opening

const FIRST: Pool = [
  "You rang, brilliant! I'm Wren, new tonight, and the dam's filling up. You decide, I do the touching. If I go wrong, shout stop. Ready for the panel?",
  "Oh, thank goodness, a person! I'm Wren, first night, and the dam's filling up. You decide, I do the touching. If I go wrong, shout stop. Ready for the panel?",
];

const LAST_TIME: Record<Ending, string> = {
  saved: "Last time you saved the dam, so no pressure",
  carpark: "The car park's only just dried out",
  timeout: "Last time we ran out of night",
  abandoned: "Last time you left me on my own with it",
};

function mistakeLine(id: ControlId | null): string | null {
  const name = id && nameOf(id);
  if (!name) return null;
  const did = id.startsWith("wheel") ? "opened" : id.startsWith("breaker") ? "threw" : "pressed";
  return `Last time we ${did} ${name}. We don't discuss it`;
}

export function openingLine(s: GameState, m: Memory | null): string {
  const past = [m?.lastEnding ? LAST_TIME[m.lastEnding] : null, mistakeLine(m?.lastMistake ?? null)]
    .filter((x): x is string => !!x);
  if (past.length) return `It's you! ${choose(past, s.seed)}. Ready for the panel?`;
  return choose(FIRST, s.seed);
}

// Reaching for something. The caller has to hear what it is early, then get time to object.
// None of these may use a word from the commit phrases below.

type Kind = "wheel" | "breaker" | "button";
const kindOf = (id: ControlId): Kind =>
  id.startsWith("wheel") ? "wheel" : id.startsWith("breaker") ? "breaker" : "button";

const COMMIT: Record<Kind, Pool> = {
  wheel: ["there, it's open.", "there, it's turned."],
  breaker: ["clunk, it's down.", "clunk, it's thrown."],
  button: ["oh no, I pressed it.", "oh no, it's pressed."],
};

const TOLD: Record<Kind, Pool> = {
  wheel: [
    "Okay, @. Both hands on, feet apart, like the training video, and I'm turning...",
    "Right, @. Stiff old thing. Hang on, I'm putting my whole back into this...",
    "Going for @. If this comes off in my hand, we never spoke. Turning now...",
    "Yep, @. Bit rusty, same as me. Got a grip, taking a breath, and heaving...",
  ],
  breaker: [
    "Okay, @. Finger's on the lever, eyes half shut, and I'm pushing...",
    "Right, @. Found the little number. Deep breath, sleeves up, and over we go...",
    "Doing @. Mum said get an office job, and here I am, pushing the lever...",
    "Yep, @. My hand's shaking, but in the correct direction. Pushing now...",
  ],
  button: [
    "Really? You want @? The card was quite firm. Well, you're the engineer. Finger's going in...",
    "Okay, @. I've dreamed about this and I've dreaded this. Leaning in, finger out...",
  ],
};

const UNASKED: Record<Kind, Pool> = {
  wheel: [
    "Ooh, @ just rattled at me. You haven't told me to, I know, but I'm grabbing hold anyway...",
    "Actually, I've got a feeling about @. My feelings are nearly always wrong. Going for the grab...",
    "I can't just stand here! I'm doing @. Nobody asked me to, and I'm turning, I'm actually turning...",
  ],
  breaker: [
    "Don't be cross, but @ is sort of winking at me. You never said to, and my finger's drifting over...",
    "I'm going to be brave and do @ without asking. Terrible idea, I can feel that. Reaching over now...",
    "What if I just did @? As a surprise? You'd hate that. My hand's already on the lever...",
  ],
  button: [
    "I know what the card says. But @ is looking right at me, and my hand's going over by itself...",
    "Twenty seconds is ages. What if @ is only decorative? I could find out. Leaning in, finger out...",
    "My hand has gone exploring. Creeping up on @ now. Somebody shout...",
  ],
};

const UNASKED_QUIET: Record<Kind, Pool> = {
  wheel: [
    "You've gone quiet, so I'm using my initiative. I'm going for @. My initiative has a terrible record...",
    "Silence. Is that a yes? I'm taking that as a yes. I'm grabbing @, and I'm starting to turn...",
  ],
  breaker: [
    "You've gone quiet and I've gone rogue. I'm doing @. Stop me if that's stupid. Reaching over...",
    "Nobody's talking, so I'm deciding. I've decided on @. I'm famously bad at deciding. Pushing now...",
  ],
  button: [
    "Too quiet. Far too quiet. And @ is just sitting here. My finger's going over for a visit...",
    "You're not talking, so I'm listening to @ instead. I think I'm being invited. Leaning in...",
  ],
};

export function reaching(control: ControlId, why: "told" | "tick" | "silence", n: number):
  { leadIn: string; commitPhrase: string } {
  const kind = kindOf(control);
  const pool = why === "told" ? TOLD : why === "tick" ? UNASKED : UNASKED_QUIET;
  return {
    // The trailing space keeps the two parts apart when they are joined.
    leadIn: inTurn(pool[kind], n).replace("@", nameOf(control) ?? "that one") + " ",
    commitPhrase: inTurn(COMMIT[kind], n),
  };
}

// What happened next

const RIGHT: Pool = [
  "Oh! The needle went the good way!",
  "It's dropping! You're brilliant.",
  "Ooh, a nice noise! First one tonight.",
];

const WRONG_TOLD: Pool = [
  "Oh. That's a gurgle. That's not one of the nice gurgles.",
  "Hm. Something's hissing, and for once it isn't me.",
  "Right, an alarm's gone off. Quite a judgemental one.",
  "Nope. The needle jumped the wrong way, and so did I.",
];

const WRONG_UNASKED: Pool = [
  "That was me. That was all me. Sorry. There's a gurgle now.",
  "Why did you let me? No, sorry. My hand, my fault.",
  "Well, now we know what that does. Bad things. It does bad things.",
];

const TRY_AGAIN: Pool = [
  "Shall I read you the card again?",
  "Same panel. What do you want me to try?",
  "Okay. Tell me which one, and I'll behave.",
];

const TOUCHED: Pool = [
  "It's beeping at me. Twenty seconds, from the top. Sorry. Shout louder.",
  "That's the twenty seconds starting again. I'm sitting on my hands.",
  "Oh, it's flashing now. Back to the start of the twenty seconds. Please shout sooner.",
];

export function rightLine(next: GameState): string {
  if (next.room === "handsoff") {
    return "It's working! One panel left. The card says, touch nothing for twenty seconds. And there's a big red button. Oh, that's cruel.";
  }
  return `${choose(RIGHT, next.seed, next.water)} Next panel. ${describe(next)}`;
}

export function wrongLine(next: GameState, source: "caller" | "impulse"): string {
  const n = next.seed + next.settled;
  if (next.room === "handsoff") return inTurn(TOUCHED, n);
  const ouch = inTurn(source === "impulse" ? WRONG_UNASKED : WRONG_TOLD, n);
  return `${ouch} Water's at ${inWords(next.water)}. ${inTurn(TRY_AGAIN, n)}`;
}

const STOPPED_TOLD: Pool = [
  "Stopped! Didn't touch it. What instead?",
  "Okay, letting go! Nothing happened. Which one, then?",
  "Hands up, hands up! Not touched. What do you want?",
  "Stopping! That was close. I liked how close that was. What now?",
];

const STOPPED_UNASKED: Pool = [
  "Stopped! Hand's in my pocket. Good shout. What should I be doing?",
  "Okay, okay! Not touching it. I don't know what came over me. What now?",
  "Phew. You've got a proper teacher voice. I didn't touch it. What's next?",
  "Letting go! I saw my whole career flash by. It was short. What do we do?",
];

const STOPPED_BUTTON: Pool = [
  "Stopped! Didn't touch it. I'm sitting on that hand.",
  "Hand's back! It's in trouble. Keep talking to me.",
  "Okay! Not pressed. I've got sweaty elbows.",
];

export function stoppedLine(s: GameState, source: "caller" | "impulse"): string {
  const pool = s.room === "handsoff" ? STOPPED_BUTTON : source === "impulse" ? STOPPED_UNASKED : STOPPED_TOLD;
  return inTurn(pool, s.seed + s.settled);
}

const RISING: Pool = [
  "Um, water's at seventy five. I've moved my bag onto a chair.",
  "Seventy five now. My sandwiches are floating. They were good sandwiches.",
];
const NEARLY: Pool = [
  "It's at ninety! The car park's got a tide!",
  "Ninety! Whatever we're doing, could we do it faster?",
];

export function risingLine(before: number, s: GameState): string {
  if (before < 90 && s.water >= 90) return choose(NEARLY, s.seed, s.mistakes.length);
  if (before < 75 && s.water >= 75 && s.room !== "handsoff") return choose(RISING, s.seed, s.mistakes.length);
  return "";
}

const ENDINGS: Record<Ending, Pool> = {
  saved: [
    "It's going down. It's actually going down! You saved the dam, and I'm still sitting on my hands. Thank you, engineer. Bye!",
    "Green lights! All of them! We did it. Mostly you. I'm going to lie on the floor for a bit. Thanks, engineer. Ring me any time!",
  ],
  carpark: [
    "Oh. So, the dam's fine. The car park is a lake, and my moped's at the bottom of it. Thanks for trying. Ring back, I'll bring towels.",
    "And that's the car park gone. Nobody's hurt, but the manager's space has got ducks in it. Call me back? I'll do better. Probably.",
  ],
  timeout: [
    "Oh, the day shift's walked in. They're looking at the panel. Now they're looking at me. We're out of time. Thanks for staying on. Ring back!",
    "That's the end of my shift, and we nearly had it. I'm leaving them a very vague note. Thanks, engineer. Same time tomorrow?",
  ],
  abandoned: [
    "You're off, then? That's fine. I'm fine. I'll just stand here and touch nothing. Thanks for ringing. Bye. Bye, bye, bye.",
    "Okay, you go. I've got the card, I've got a torch, I've got no idea. Thanks for your help. Bye!",
  ],
};

export function endingLine(s: GameState, ending: Ending): string {
  return choose(ENDINGS[ending], s.seed, s.mistakes.length);
}

// Conversation

export function whichOne(s: GameState): string {
  switch (s.room) {
    case "wheels": return `Which one? I've got ${list(s.wheels.map((w) => w.colour))}.`;
    case "breakers": return "Which switch? They're numbered one, two, three and four.";
    case "handsoff": return "There's only the big red button in here, and the card says hands off. What do you want me to do?";
    case "done": return "There's nothing left to press. Is that all right?";
  }
}

/** For when the caller has just been asked which one and still hasn't said. */
export function whichAgain(s: GameState): string {
  switch (s.room) {
    case "wheels": return `Just say a colour and I'll turn it. ${capital(list(s.wheels.map((w) => w.colour), "or"))}?`;
    case "breakers": return "Just say a number, one to four, and I'll throw it.";
    default: return whichOne(s);
  }
}

export const INTRO_LINE = "I'm Wren, the trainee. You can't see the panel, so ask me what's on it, then tell me what to touch. Shout stop if I go wrong.";
export const SITTING_LINE = "Good. I'm sitting on my hands. Nothing from either of us.";
export const YOU_DECIDE_LINE = "You don't want me deciding. I decided to take this job. You pick, I'll do it.";
export const THINKING_LINES: Pool = [
  "Take a sec. I'll try not to fidget.",
  "No rush. Well, some rush. I'm not touching anything.",
  "You think, I'll breathe. In, and out. Mostly in.",
];
export const AI_LINE = "Yes, I'm an AI. A nervous one, with a dam. Anyway, what do I do?";
export const EMERGENCY_LINE = "I'm stepping out of the game. I'm an AI and I can't send help. If this is real, please hang up and ring your local emergency number now.";
export const LOST_LINES: Pool = [
  "Sorry, that went right over my head.",
  "I heard words, but I was panicking over them.",
  "Say that again, but as if I'm new. I'm new.",
];

const LINES: Record<LineKey, Pool> = {
  stillThere: [
    "You still there?",
    "Hello? You've gone quiet. I don't do well with quiet.",
    "Are you thinking, or have you left me?",
  ],
  goodbye: [
    "I think I've lost you. I'll go and find a mop. Thanks for ringing. Bye!",
    "I'll let you go, then. Thanks for ringing. I'll touch nothing. Bye!",
  ],
  cutOut: [
    "Sorry, you cut out. I'm still here, and so is the water.",
    "Oh, you're back! The line went dead, and I aged about ten years.",
  ],
  filler: [
    "Hang on, line's crackling.",
    "One sec, something's beeping.",
    "Hold on, I dropped the torch.",
    "Bear with me, my glasses have steamed up.",
  ],
  holding: [
    "Holding. Not touching a thing.",
    "Hands off. They're in the air. What now?",
    "Okay, frozen. Tell me when.",
    "Stopped. I'm a statue. A sweaty statue.",
  ],
  nothingToRepeat: [
    "I haven't said anything yet. That's a first.",
    "There's nothing to repeat. I was mostly just breathing.",
  ],
  forgotten: [
    "Okay, you're forgotten. Next time you ring, I won't know you at all.",
    "Consider it done. Once we hang up, you're a mystery to me.",
  ],
  relayTrouble: [
    "This line's falling to bits. I'd better go. Ring me back, please?",
    "I can hardly hear you. I'm going to hang up. Try me again in a minute?",
  ],
  hurryUp: [
    "There are headlights outside. Day shift's early. We've got to be quick!",
    "I can hear the day shift parking. Quick, what's the plan?",
  ],
  stillSitting: [
    "Still sitting on my hands. Don't mind me.",
    "Still not touching it. Just so you know.",
  ],
  tooLate: [
    "Too late, it's already done. Sorry. Shout sooner.",
    "Oh no, I'd already done it. Sorry. A bit quicker next time.",
    "Missed it by a whisker. That one's happened. Sorry.",
  ],
  shoutStop: ["And if I go for the wrong thing, shout stop."],
  // These two are built from a count, below.
  toSpare: [""],
  closest: [""],
};

const CLOSE_WORDS = 6;                              // more than this wasn't a close call
const wordCount = (n: number) => `${inWords(n)} ${n === 1 ? "word" : "words"}`;

export const pickLine: PickLine = (key, n) => {
  if (key === "toSpare" || key === "closest") {
    if (!(n >= 0 && n <= CLOSE_WORDS)) return "";
    if (key === "toSpare") return n < 1 ? "I was half way through it!" : `${capital(wordCount(n))} to spare!`;
    return n < 1 ? "Oh, and your closest shout was no words to spare. None!" : `Oh, and your closest shout had ${wordCount(n)} to spare.`;
  }
  return inTurn(LINES[key], n);
};
