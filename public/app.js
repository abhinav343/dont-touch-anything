const $ = (id) => document.getElementById(id);
const el = {
  scene: $("scene"), dry: $("dry"), wet: $("wet"), log: $("log"), scroll: $("desk-scroll"),
  intro: $("intro"), title: $("status-title"), text: $("status-text"), waterNote: $("water-note"), water: $("water-text"),
  start: $("start"), call: $("call"), recheck: $("recheck"), phone: $("phone"), phoneLink: $("phone-link"),
  controls: $("controls"), stop: $("stop"), again: $("again"), mute: $("mute"), hangup: $("hangup"), announce: $("announce"),
};

// The flooded copy of the room sits on top of the dry one and is clipped at the waterline.
el.wet.innerHTML = el.dry.innerHTML;

// The SDK would otherwise fetch its sounds from another host.
const SOUNDS = Object.fromEntries(
  ["incoming", "disconnect", "dtmf0", "dtmf1", "dtmf2", "dtmf3", "dtmf4", "dtmf5", "dtmf6", "dtmf7", "dtmf8", "dtmf9", "dtmfs", "dtmfh"]
    .map((k) => [k, "/vendor/silence.wav"]),
);
SOUNDS.outgoing = "/vendor/ring.wav";

const STATES = {
  idle: ["", ""],
  mic: ["Can Wren hear you?", "Your browser is asking to use the microphone. Choose Allow."],
  blocked: ["Your microphone is blocked", "Wren can’t hear you. Open the site settings from the icon beside the address bar, set Microphone to Allow, then call again. On a phone, also check that the browser app itself is allowed to use the microphone."],
  nomic: ["No microphone found", "Plug one in or switch it on, check that no other app is holding it, then call again."],
  unsupported: ["This browser can’t make the call", "Try a current version of Chrome, Edge, Firefox or Safari, opened directly rather than inside another app."],
  ringing: ["Ringing…", "Get ready to talk. Headphones help."],
  live: ["Wren’s on the line", "Talk normally. Shout “stop” if you have to."],
  busy: ["The line’s busy", "Wren can only take a couple of calls at once. Give it a few minutes, then try again."],
  limited: ["That’s the lot for now", "The call limit has been reached. Try again in an hour, or tomorrow."],
  closed: ["The line’s closed", "Wren isn’t taking calls at the moment. Please come back another day."],
  failed: ["The call didn’t connect", "Something went wrong between you and the dam. Check your connection and call again."],
  dropped: ["The line dropped", "You were cut off before the night was over. Call again for a fresh panel."],
  early: ["The line hung up", "The call ended before the game began. The line may be busy or closed, so give it a few minutes and call again."],
  hungup: ["You hung up", "Wren is now alone with the water. Call back when you’re ready."],
};
const ENDINGS = {
  saved: ["You saved the dam", "The water is going down and Wren can breathe. Ring again: the panel changes every time."],
  carpark: ["The car park is a lake", "The water won this one. Nobody’s hurt, but several cars are very surprised. Fancy another go?"],
  timeout: ["Out of time", "The night ran out before the dam was sorted. Call again and keep it brisk."],
  abandoned: ["You left Wren to it", "The call ended before the job was done. Wren would love another go."],
};

let state = "idle";
let session = null; // the call in progress
let lineState = "idle"; // what /api/status last said: idle, busy, limited or closed

const IN_CALL = new Set(["mic", "ringing", "live"]);

function setState(next, extra) {
  state = next;
  document.body.dataset.state = next;
  const [title, text] = extra || STATES[next];
  el.title.textContent = title;
  el.text.textContent = text;
  el.title.hidden = !title;
  el.text.hidden = !text;

  const inCall = IN_CALL.has(next);
  const hasLog = el.log.childElementCount > 0;
  const view = inCall || hasLog ? "call" : "home";
  document.body.dataset.view = view;
  el.intro.hidden = view === "call" || !["idle", "busy", "closed"].includes(next);
  el.log.hidden = !hasLog;
  el.controls.hidden = !inCall;
  el.start.hidden = inCall;
  if (!inCall) el.waterNote.hidden = true;
  el.stop.disabled = el.again.disabled = el.mute.disabled = next !== "live";
  el.hangup.textContent = next === "live" ? "Hang up" : "Cancel";

  const shut = lineState !== "idle";
  el.call.disabled = shut;
  el.call.textContent = next === "idle" || shut ? "Call Wren" : "Call Wren again";
  el.recheck.hidden = !(shut || next === "busy" || next === "closed");
}

function announce(text) {
  el.announce.textContent = "";
  setTimeout(() => { el.announce.textContent = text; }, 50);
}

/* Water */
let lastWater = 60;
function setWater(water) {
  const w = Math.max(0, Math.min(100, Math.round(water)));
  el.scene.style.setProperty("--level", String(Math.max(0.06, Math.min(1, (w - 45) / 55))));
  // Kept current for anyone who reads it; only two thresholds are announced.
  el.water.textContent = `Water at ${w}. It floods at 100.`;
  if (lastWater < 90 && w >= 90) announce("The water is very close to flooding.");
  else if (lastWater < 75 && w >= 75) announce("The water is getting high.");
  lastWater = w;
}
const ROOMS = { wheels: "Wren is at the wheels.", breakers: "Wren is at the switches.", handsoff: "Hands off everything." };

/* Transcript */
function follow(change) {
  const s = el.scroll;
  const atEnd = s.scrollHeight - s.scrollTop - s.clientHeight < 80;
  change();
  el.log.hidden = false;
  if (atEnd) s.scrollTop = s.scrollHeight;
}
function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}
function addLine(who, text, cut) {
  follow(() => {
    const wren = who === "wren";
    const li = el.log.appendChild(node("li", wren ? "wren" : "caller"));
    li.classList.toggle("cut", cut);
    li.append(node("span", "who", wren ? "Wren" : "You"), node("span", "words", text));
    if (cut) li.append(node("span", "cutmark", wren ? "you cut in" : "cut off"));
  });
}

const NUMBERS = ["zero", "one", "two", "three", "four"];
function describe(control) {
  const [kind, which] = String(control).split(":");
  if (kind === "wheel") return { kind, which, name: `the ${which} wheel`, past: "turned" };
  if (kind === "breaker") return { kind, which, name: `switch ${NUMBERS[which] || which}`, past: "thrown" };
  if (kind === "button") return { kind, which, name: `the big ${which} button`, past: "pressed" };
  return { kind: "button", which, name: "a control", past: "used" };
}
const WHEEL_COLOURS = { red: "#ff4a1c", blue: "#2f6bff", green: "#1fbf5b" };
let momentTimer;
let pending = null; // the list item for the reach still in the air

function showAction(control, phase) {
  const d = describe(control);
  const cap = d.name[0].toUpperCase() + d.name.slice(1);
  const words = {
    reaching: [`Wren is reaching for ${d.name}…`, ""],
    done: ["Done.", `${cap} has been ${d.past}.`],
    stopped: ["Stopped!", `Wren’s hand never got to ${d.name}.`],
  }[phase];
  if (!words) return;

  follow(() => {
    const li = pending && pending.control === control && phase !== "reaching" ? pending.li : el.log.appendChild(node("li"));
    li.className = `moment ${phase}`;
    li.replaceChildren(node("strong", "", words[0]), node("span", "", words[1]));
    pending = phase === "reaching" ? { control, li } : null;
  });

  clearTimeout(momentTimer);
  const s = el.scene;
  s.dataset.kind = d.kind;
  s.style.setProperty("--wheel", WHEEL_COLOURS[d.which] || "#ff4a1c");
  s.querySelectorAll(".num").forEach((n) => { n.textContent = d.which || ""; });
  delete s.dataset.stamp;
  s.dataset.phase = phase;
  if (phase === "reaching") return;
  s.querySelector(".stamp").textContent = words[0];
  void s.offsetWidth; // restart the stamp animation
  s.dataset.stamp = phase;
  announce(`${words[0]} ${words[1]}`);
  momentTimer = setTimeout(resetScene, 2600);
}
function resetScene() {
  clearTimeout(momentTimer);
  delete el.scene.dataset.kind;
  delete el.scene.dataset.phase;
  delete el.scene.dataset.stamp;
}

function showEnding(ending) {
  const found = ENDINGS[ending];
  if (!found || !session || session.ending) return;
  session.ending = ending;
  follow(() => {
    const li = el.log.appendChild(node("li", "ending"));
    li.append(node("strong", "", found[0]), node("span", "", found[1]));
  });
  announce(`${found[0]}. ${found[1]}`);
}

/* Live transcript socket. The call carries on whether or not this works. */
function watch(s, callSid) {
  if (session !== s || s.finished || !callSid) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  let ws;
  try { ws = new WebSocket(`${proto}//${location.host}/watch/${encodeURIComponent(callSid)}?t=${encodeURIComponent(s.viewKey)}`); }
  catch { return; }
  s.ws = ws;
  let replay = s.heard; // a new connection sends the transcript again
  ws.onmessage = (m) => {
    if (session !== s) return;
    let e;
    try { e = JSON.parse(m.data); } catch { return; }
    if (!e || typeof e !== "object") return;
    if (replay && e.type === "line") { el.log.replaceChildren(); pending = null; s.ending = null; replay = false; }
    if (e.type === "line" && typeof e.text === "string") { s.heard = true; addLine(e.who, e.text, e.cut === true); }
    else if (e.type === "state") {
      if (Number.isFinite(e.water)) setWater(e.water);
      if (state === "live" && Object.hasOwn(ROOMS, e.room) && el.text.textContent !== ROOMS[e.room]) el.text.textContent = ROOMS[e.room];
    } else if (e.type === "action") showAction(e.control, e.phase);
    else if (e.type === "ended") showEnding(e.ending);
  };
  ws.onclose = () => {
    if (session !== s || s.finished || s.ending) return;
    if (s.tries < 5) {
      s.tries += 1;
      s.retry = setTimeout(() => watch(s, callSid), 600 * s.tries);
    } else if (state === "live") {
      el.text.textContent = "The written transcript has stopped, but your call hasn’t. Carry on talking.";
    }
  };
}

/* The call */
function visitorId() {
  const fresh = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    let id = localStorage.getItem("dta-who");
    if (!id) localStorage.setItem("dta-who", (id = fresh()));
    return id;
  } catch { return fresh(); }
}

// Ends the current call and settles on one final state.
function finish(s, outcome) {
  if (session !== s || s.finished) return;
  s.finished = true;
  clearTimeout(s.retry);
  clearTimeout(s.timeout);
  const settle = () => {
    if (session !== s) return;
    session = null;
    s.ws?.close();
    try { s.device?.destroy(); } catch { /* already gone */ }
    resetScene();
    if (pending) { pending.li.remove(); pending = null; }
    if (s.ending) setState("over", ["Call over", "Ring again for a different panel."]);
    else setState(outcome);
    (el.call.disabled ? el.recheck : el.call).focus({ preventScroll: true });
    el.scroll.scrollTop = el.scroll.scrollHeight;
  };
  // Give the socket a moment to deliver the ending before judging the outcome.
  if (s.accepted && !s.ending && s.ws && outcome !== "hungup") setTimeout(settle, 700);
  else settle();
}
function fail(s, outcome) {
  if (session !== s) return;
  finish(s, outcome);
  try { s.call?.disconnect(); } catch { /* not connected */ }
}
function errorOutcome(s, error) {
  const code = error?.code;
  if (code === 31401 || code === 31208) return "blocked";
  if (code === 31402 || code === 31201) return "nomic";
  return s.accepted ? "dropped" : "failed";
}

async function startCall() {
  if (session || lineState !== "idle") return;
  const s = { tries: 0, ending: null, accepted: false, finished: false, heard: false };
  session = s;
  el.log.replaceChildren();
  pending = null;
  resetScene();
  lastWater = 60;
  setWater(60);
  setMuted(false);

  if (!navigator.mediaDevices?.getUserMedia || !window.Twilio?.Device) return finish(s, "unsupported");
  setState("mic");
  el.hangup.focus({ preventScroll: true });
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch (e) {
    const name = e?.name;
    return finish(s, name === "NotAllowedError" || name === "SecurityError" ? "blocked" : "nomic");
  }
  if (session !== s) return;

  setState("ringing");
  s.timeout = setTimeout(() => fail(s, "failed"), 30000);
  try {
    const res = await fetch("/api/token", { method: "POST", signal: AbortSignal.timeout(15000) });
    const body = await res.json().catch(() => ({}));
    if (session !== s) return;
    if (!res.ok || !body.token) {
      const known = ["limited", "busy", "closed"].includes(body.error) ? body.error : null;
      return finish(s, known || (res.status === 429 ? "limited" : "failed"));
    }
    s.viewKey = body.viewKey;
    s.device = new window.Twilio.Device(body.token, { sounds: SOUNDS, closeProtection: true });
    s.device.on("error", (e) => {
      // Signalling hiccups can leave a connected call running; only give up if it isn't.
      if (s.accepted && s.call?.status() !== "closed") return;
      fail(s, errorOutcome(s, e));
    });
    const call = await s.device.connect({ params: { who: visitorId(), viewKey: body.viewKey } });
    if (session !== s) { call.disconnect(); return; }
    s.call = call;
    call.on("accept", () => {
      if (session !== s) return;
      clearTimeout(s.timeout);
      s.accepted = true;
      setState("live");
      el.water.textContent = "Water at 60. It floods at 100.";
      el.waterNote.hidden = false;
      el.stop.focus({ preventScroll: true });
      watch(s, call.parameters?.CallSid);
    });
    call.on("reconnecting", () => { if (session === s) el.text.textContent = "The signal’s wobbling. Hang on…"; });
    call.on("reconnected", () => { if (session === s) el.text.textContent = STATES.live[1]; });
    call.on("error", (e) => {
      if (call.status() === "closed") fail(s, errorOutcome(s, e));
    });
    call.on("cancel", () => finish(s, "failed"));
    call.on("reject", () => finish(s, "busy"));
    // A hang-up from the far end: decide what it was from what we were told.
    call.on("disconnect", () => finish(s, !s.accepted ? "failed" : s.heard ? "dropped" : "early"));
  } catch (e) {
    fail(s, errorOutcome(s, e));
  }
}

function hangUp() {
  const s = session;
  if (!s) return;
  finish(s, s.accepted ? "hungup" : "idle");
  try { s.call?.disconnect(); s.device?.disconnectAll(); } catch { /* nothing to close */ }
}

function setMuted(on) {
  session?.call?.mute(on);
  el.mute.setAttribute("aria-pressed", String(on));
  el.mute.textContent = on ? "Muted" : "Mute";
}

el.call.addEventListener("click", startCall);
el.hangup.addEventListener("click", hangUp);
el.stop.addEventListener("click", () => session?.call?.sendDigits("#"));
el.again.addEventListener("click", () => session?.call?.sendDigits("*"));
el.mute.addEventListener("click", () => setMuted(el.mute.getAttribute("aria-pressed") !== "true"));
el.recheck.addEventListener("click", () => checkLine(true));
window.addEventListener("pagehide", () => session?.device?.destroy());

async function checkLine(asked) {
  try {
    const res = await fetch("/api/status", { signal: AbortSignal.timeout(8000), cache: "no-store" });
    if (!res.ok) throw new Error("status");
    const info = await res.json();
    if (typeof info.phoneNumber === "string" && info.phoneNumber.trim()) {
      el.phoneLink.textContent = info.phoneNumber;
      el.phoneLink.href = `tel:${info.phoneNumber.replace(/[^+\d]/g, "")}`;
      el.phone.hidden = false;
    } else el.phone.hidden = true;
    lineState = info.open ? "idle" : ["busy", "limited"].includes(info.reason) ? info.reason : "closed";
  } catch {
    lineState = "idle"; // let them try; the call itself will say if it can't
  }
  if (session) return;
  if (lineState !== "idle") return setState(lineState);
  if (!asked) return;
  el.log.replaceChildren();
  setState("idle");
  announce("The line is open.");
  el.call.focus();
}

setWater(60);
checkLine(false);
