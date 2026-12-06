// WHAT THE STOP HOOK HOLDS A TURN FOR WHEN NO WATCH IS RUNNING — and what the letterbox is told.
//
// ⚠ Measured 2026-12-06 on a live seat with a 383,000-token context. Its watch announced an ANSWER
// to its own REQUEST at 16:55:51; the agent acted on it without an `inbox` call, so the entry
// stayed unread; and at 17:50:12, with no watch running, the Stop hook held a turn on the same
// entry. The whole reply was "the answer I already know, nothing to do". Over 30 days 269 of the
// 1,118 Stop-hook holds were on an entry the same seat's watch had already announced.
//
// Four things came out of it, and each has its block here:
//   1. an ANSWER or FACT the seat's own watch already announced does not hold a turn again;
//   2. the Stop hook records what the turn ended on, for the letterbox;
//   3. the letterbox is told whose entry a reply answers, and what the seat is waiting on;
//   4. without a watch, a FACT or ANSWER is put to the letterbox before it holds a turn.
//
// The hook and the CLI run as real processes, the way Claude Code runs them; the letterbox is the
// stub (`fake-letterbox.mjs`) — what is under test is what the hook DOES with a verdict.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync, spawn } from "node:child_process"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = mkdtempSync(join(tmpdir(), "sac-weigh-"))
process.env.SET_AGENT_COMM_DIR = ROOT
const store = await import("../src/store.mjs")
const triage = await import("../src/triage.mjs")
const SAC = join(HERE, "..", "bin", "sac.mjs")
const STOP = join(HERE, "..", "hooks", "stop.mjs")
const LETTERBOX = join(HERE, "fake-letterbox.mjs")
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }))

// One window per simulated session (`SET_AGENT_OWNER_PID`), or the real `claude` above the test
// runner would — correctly — put them all on one seat.
let nextWindow = 910000
const windows = {}
const env = (agent, session, room, extra = {}) => ({
  ...process.env, SET_AGENT_COMM_DIR: ROOT, SET_AGENT_NAME: agent, SET_AGENT_ROOM: room,
  CLAUDE_CODE_SESSION_ID: session,
  SET_AGENT_OWNER_PID: String(windows[`${agent}#${session}`] ??= nextWindow++),
  SET_AGENT_TRIAGE_BIN: LETTERBOX, SET_AGENT_QUIET_MS: "100", SET_AGENT_SAFETY_NET: "off",
  SET_AGENT_HEADLESS: "0", ...extra,
})
const sac = (agent, session, room, ...args) =>
  spawnSync(process.execPath, [SAC, ...args], { env: env(agent, session, room), encoding: "utf8" })
const sent = r => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }
const stopHook = (agent, session, room, extra = {}, payload = {}) =>
  JSON.parse(spawnSync(process.execPath, [STOP], {
    env: env(agent, session, room, extra), encoding: "utf8",
    input: JSON.stringify({ cwd: "/x", session_id: session, ...payload }),
  }).stdout || "{}")
const waitOnce = (agent, session, room, ms = 8000) => new Promise(resolve => {
  const p = spawn(process.execPath, [SAC, "wait", "--once", room], { env: env(agent, session, room) })
  let text = ""
  p.stdout.on("data", d => { text += d })
  let timedOut = false
  p.on("exit", code => resolve({ code: timedOut ? null : code, text }))
  setTimeout(() => { timedOut = true; p.kill() }, ms)
})
const ledger = seat => {
  try {
    return readFileSync(join(ROOT, "stats", `${seat}.jsonl`), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l))
  } catch { return [] }
}

// ── 1. told once is told ──────────────────────────────────────────────────────

test("an ANSWER the seat's own watch already ANNOUNCED does not hold a later turn — and stays unread", async () => {
  sac("asker", "a1", "told", "register", "told")
  sac("helper", "h1", "told", "register", "told")
  const asked = sent(sac("asker", "a1", "told", "send", "told", "REQUEST", "Please switch the three reviewers to the smaller model.", "--to", "helper"))
  const answer = sent(sac("helper", "h1", "told", "send", "told", "ANSWER", "Done, commit 73be83a on main.", "--re", asked.ts, "--to", "asker"))

  // The watch announces it: this is the turn the entry was entitled to.
  const out = await waitOnce("asker", "a1", "told")
  assert.equal(out.code, 0, "the watch did not exit on the answer")
  assert.match(out.text, /ANSWER from helper#h1 in "told"/)
  assert.match(out.text, /This watch has exited — run it again the same way/,
    "the announcement no longer says to re-arm, and nothing else will: the Stop hook does not hold on this entry any more")

  // The agent acted on the notification and never called `inbox`. The turn ends, no watch runs.
  assert.deepEqual(stopHook("asker", "a1", "told"), {}, "a turn was held on an entry that already had its turn")
  assert.deepEqual(stopHook("asker", "a1", "told"), {}, "…and again at the next Stop")
  assert.match(sac("asker", "a1", "told", "peek", "told").stdout, /73be83a/,
    "not holding on it turned into not delivering it")

  // Said once in the ledger, however many turns end while it sits unread.
  const noted = ledger("asker#a1").filter(r => r.k === "decision" && r.by === "announced" && r.entry === answer.ts)
  assert.equal(noted.length, 1, `recorded ${noted.length} times — one line per Stop would drown the number`)
  assert.equal(noted[0].path, "stop")
  assert.equal(noted[0].woke, false)
})

test("…but the same ANSWER, never announced, still holds — a reply to this seat's own entry is not weighed", () => {
  sac("asker", "a2", "fresh", "register", "fresh")
  sac("helper", "h2", "fresh", "register", "fresh")
  const asked = sent(sac("asker", "a2", "fresh", "send", "fresh", "REQUEST", "Is the export merged?", "--to", "helper"))
  sent(sac("helper", "h2", "fresh", "send", "fresh", "ANSWER", "Merged an hour ago.", "--re", asked.ts, "--to", "asker"))
  // The letterbox would say no — and is not asked: nobody but the asker reads its own answer.
  const out = stopHook("asker", "a2", "fresh", { SET_AGENT_TRIAGE_SAYS: "no" })
  assert.equal(out.decision, "block", "the asker's turn ended on the answer it was waiting for")
  assert.match(out.reason, /Merged an hour ago/)
})

test("…and an announced REQUEST still holds: it owes an answer, and the hold is how it gets one", async () => {
  sac("worker", "w1", "owed", "register", "owed")
  sac("boss", "b1", "owed", "register", "owed")
  sent(sac("boss", "b1", "owed", "send", "owed", "REQUEST", "Re-run the billing eval and report.", "--to", "worker#w1"))
  const out = await waitOnce("worker", "w1", "owed")
  assert.match(out.text, /REQUEST from boss#b1/)
  const held = stopHook("worker", "w1", "owed", { SET_AGENT_TRIAGE_SAYS: "no" })
  assert.equal(held.decision, "block", "an unanswered REQUEST addressed to the seat let the turn end")
})

// ── 4. no watch: a FACT or an ANSWER is weighed before it holds a turn ────────

// `solo` has ONE session, so its project name can only mean that session and the rule wakes it;
// the sender is another project, so neither the sibling nor the reply exemption applies. That is
// exactly the entry only a reader can judge.
sac("solo", "s1", "weigh", "register", "weigh")
sac("api", "p1", "weigh", "register", "weigh")
const toSolo = (type, text, to = "solo") => sent(sac("api", "p1", "weigh", "send", "weigh", type, text, "--to", to))

test("without a watch, a FACT the letterbox declines does not hold the turn — delivered, unread, recorded", () => {
  const fact = toSolo("FACT", "The nightly backup ran in 4m12s, nothing changed.")
  assert.deepEqual(stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE_SAYS: "no" }), {},
    "the letterbox said no and the turn was held anyway")
  assert.match(sac("solo", "s1", "weigh", "peek", "weigh").stdout, /nightly backup/,
    "declining to HOLD turned into declining to DELIVER")
  const rec = ledger("solo#s1").filter(r => r.k === "decision" && r.entry === fact.ts && r.path === "stop")
  assert.deepEqual(rec.map(r => [r.by, r.woke]), [["letterbox", false]])
  assert.equal(ledger("solo#s1").filter(r => r.k === "wake" && r.entry === fact.ts).length, 0,
    "a hold was recorded for a turn that was not held")
  // The nudge is spent, as in the watch: the model is not asked about the same entry at every Stop.
  assert.deepEqual(stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE_SAYS: "yes" }), {},
    "a declined entry was put to the letterbox again at the next Stop")
})

test("…one it approves holds it, as before", () => {
  const fact = toSolo("FACT", "I am about to rewrite the file you are editing.")
  const out = stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE_SAYS: "yes" })
  assert.equal(out.decision, "block")
  assert.match(out.reason, /about to rewrite/)
  assert.deepEqual(ledger("solo#s1").filter(r => r.entry === fact.ts && r.path === "stop").map(r => [r.by, r.woke]),
    [["letterbox", true]])
  assert.equal(ledger("solo#s1").filter(r => r.k === "wake" && r.how === "blocked" && r.entry === fact.ts).length, 1)
})

test("…and what it declined earlier is not put to it again when a newer entry arrives", () => {
  sac("lone", "l1", "again", "register", "again")
  sac("api", "p2", "again", "register", "again")
  const first = sent(sac("api", "p2", "again", "send", "again", "FACT", "Status: the docs site is deployed.", "--to", "lone"))
  assert.deepEqual(stopHook("lone", "l1", "again", { SET_AGENT_TRIAGE_SAYS: "no" }), {})
  const second = sent(sac("api", "p2", "again", "send", "again", "FACT", "I am about to move the file you are in.", "--to", "lone"))
  // The stub now says yes to whatever it is shown — so if the first were shown again, it would hold too.
  const out = stopHook("lone", "l1", "again", { SET_AGENT_TRIAGE_SAYS: "yes" })
  assert.equal(out.decision, "block")
  assert.match(out.reason, /^\[set-agent-comm\] Something that needs you arrived while you were working: 1 in "again"/,
    "the entry declined a turn ago was counted into the hold")
  const verdicts = e => ledger("lone#l1").filter(r => r.k === "decision" && r.entry === e.ts && r.path === "stop")
  assert.equal(verdicts(first).length, 1, "the same entry was judged twice")
  assert.deepEqual(verdicts(second).map(r => r.woke), [true])
})

test("…an UNREACHABLE letterbox holds it — the failure direction is a hold, never a pass", () => {
  const fact = toSolo("FACT", "Renamed listInvoices() to fetchInvoices(); every caller must follow.")
  const out = stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE_BIN: join(HERE, "no-such-letterbox") })
  assert.equal(out.decision, "block", "no letterbox, and the turn ended on the entry")
  assert.deepEqual(ledger("solo#s1").filter(r => r.entry === fact.ts && r.path === "stop").map(r => [r.by, r.woke]),
    [["letterbox-failed", true]], "a failure was recorded as a verdict")
})

test("…and one that never answers holds it too, inside the hook's own short deadline", () => {
  toSolo("FACT", "Deployed the docs site, no code change.")
  const started = Date.now()
  const out = stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE_SAYS: "hang", SET_AGENT_STOP_TRIAGE_MS: "400" })
  assert.equal(out.decision, "block", "a silent letterbox let the turn end")
  assert.ok(Date.now() - started < 6000, `the hook sat on the end of a turn for ${Date.now() - started} ms`)
})

test("a REQUEST is never put to the letterbox — it holds whatever the model would say", () => {
  toSolo("REQUEST", "solo: please add the vatRate column before you merge.")
  const out = stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE_SAYS: "no" })
  assert.equal(out.decision, "block", "a request addressed to the project was weighed away")
  assert.match(out.reason, /vatRate/)
})

test("…nor a FACT that names this seat alone — a direct address is not second-guessed here either", () => {
  const fact = toSolo("FACT", "Your branch is rebased, pull before you push.", "solo#s1")
  const out = stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE_SAYS: "no" })
  assert.equal(out.decision, "block")
  assert.deepEqual(ledger("solo#s1").filter(r => r.entry === fact.ts && r.path === "stop").map(r => [r.by, r.woke]),
    [["rule", true]])
})

test("with the letterbox switched off the hook holds as it always did, and records no verdict", () => {
  const fact = toSolo("FACT", "Weekly summary: 14 PRs merged.")
  const out = stopHook("solo", "s1", "weigh", { SET_AGENT_TRIAGE: "off" })
  assert.equal(out.decision, "block")
  assert.equal(ledger("solo#s1").filter(r => r.entry === fact.ts && r.path === "stop").length, 0)
})

// ── 2. what the turn ended on ─────────────────────────────────────────────────

test("the Stop hook records what the turn ended on — the tail, bounded — and nothing when it is not handed over", () => {
  sac("teller", "t1", "said", "register", "said")
  assert.equal(store.lastSaid("teller#t1"), null)
  stopHook("teller", "t1", "said", {}, { last_assistant_message: "The three held files are committed and pushed.\n\nNo uncommitted work is left on this thread and no subagent is running." })
  const said = store.lastSaid("teller#t1")
  assert.match(said.text, /No uncommitted work is left on this thread and no subagent is running\.$/)
  assert.doesNotMatch(said.text, /\n/, "the text rides in a prompt line — it is flattened")
  assert.ok(said.minutes <= 1)

  const long = `${"filler ".repeat(400)}Ready for /clear.`
  stopHook("teller", "t1", "said", {}, { last_assistant_message: long })
  const tail = store.lastSaid("teller#t1").text
  assert.ok(tail.length <= store.LAST_SAID_CHARS + 1, `${tail.length} characters kept`)
  assert.match(tail, /^….*Ready for \/clear\.$/, "it kept the beginning of a long turn, not its end")

  // A harness that does not hand the message over leaves the last one standing.
  stopHook("teller", "t1", "said", {}, { permission_mode: "acceptEdits" })
  assert.match(store.lastSaid("teller#t1").text, /Ready for \/clear\.$/)

  // ⚠ OWNER-ONLY, and NOT in the doorbell record. That record is world-readable (664 in a 775
  // directory, measured on the live store) and this is a piece of a transcript, which is 600
  // under a 700 directory — the text keeps the transcript's permissions.
  const file = join(ROOT, "said", "teller#t1.json")
  assert.equal(statSync(file).mode & 0o777, 0o600, "the tail of a private transcript is readable by others")
  assert.equal(statSync(join(ROOT, "said")).mode & 0o777, 0o700)
  assert.doesNotMatch(readFileSync(join(ROOT, "doorbells", "teller#t1.json"), "utf8"), /Ready for|said/,
    "the transcript's tail leaked into the doorbell record")
  assert.equal(store.doorbellOf("teller#t1").mode, "acceptEdits", "the doorbell record itself is untouched")
})

// ── 3. what the letterbox is told ─────────────────────────────────────────────

test("the letterbox is told what the seat last said, what it waits on, and whose entry a reply answers", () => {
  for (const [agent, session] of [["shop", "x1"], ["shop", "x2"], ["bank", "k1"]]) sac(agent, session, "ctx", "register", "ctx")
  stopHook("shop", "x1", "ctx", {}, { last_assistant_message: "Handoff written; nothing is left on this thread." })
  const mine = sent(sac("shop", "x1", "ctx", "send", "ctx", "REQUEST", "bank: which rounding does the gross use?", "--to", "bank"))
  const siblings = sent(sac("shop", "x2", "ctx", "send", "ctx", "QUESTION", "bank: is the sandbox up?", "--to", "bank"))
  const theirs = sent(sac("bank", "k1", "ctx", "send", "ctx", "QUESTION", "shop: who owns the export?", "--to", "shop"))

  const live = ["shop#x1", "shop#x2"]
  const about = re => triage.context({ entry: { re }, room: "ctx", seat: "shop#x1", live })

  const c = about(siblings.ts)
  assert.match(c.said.text, /Handoff written/)
  assert.deepEqual(c.open.map(o => [o.type, o.ts]), [["REQUEST", mine.ts]], "what this seat itself is waiting on")
  assert.match(c.open[0].text, /which rounding/)
  assert.deepEqual(c.asker, { seat: "shop#x2", kind: "sibling-live" })

  // The sibling's window has closed: the answer may now be this seat's to pick up.
  assert.deepEqual(triage.context({ entry: { re: siblings.ts }, room: "ctx", seat: "shop#x1", live: ["shop#x1"] }).asker,
    { seat: "shop#x2", kind: "sibling-gone" })
  assert.deepEqual(about(theirs.ts).asker, { seat: "bank#k1", kind: "other" })
  // This seat's own entry never reaches the model (`via: "reply"`), so the prompt has no line for it…
  assert.equal(about(mine.ts).asker, null)
  // …and a `re:` that points at nothing is unknown, never a guess.
  assert.equal(about("2026-01-01T00:00:00.000+01:00").asker, null)
  assert.equal(triage.context({ entry: {}, room: "ctx", seat: "shop#x1", live }).asker, null)

  const entry = { type: "ANSWER", from: "bank#k1", to: ["shop"], re: siblings.ts, text: "The sandbox is up." }
  const text = triage.prompt({ seat: "shop#x1", focus: null, entry, room: "ctx", live, ...c })
  assert.match(text, /last said:  "Handoff written; nothing is left on this thread\."/)
  assert.match(text, /waiting on: 1 entry of its own, still unanswered — REQUEST to bank: "bank: which rounding/)
  assert.match(text, /re:   an entry written by shop#x2 — ANOTHER session of your project, which is still open/)

  // A caller from before this — the corpus, an older watch — gets the prompt it always got.
  const plain = triage.prompt({ seat: "shop#x1", focus: null, entry: { ...entry, re: undefined }, room: "ctx" })
  assert.doesNotMatch(plain, /last said:|waiting on: |re:   an entry/)
})
