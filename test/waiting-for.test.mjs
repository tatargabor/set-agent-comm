// A DECLARED WAIT AND A KNOCK ON A PAIR ROOM — the two measured failures set-core reported on
// 2026-11-29:
//
//   · B-276: agent B ran `sac wait --once` waiting for "box1 free"; the device-lab session
//     posted exactly that as a BROADCAST FACT (it had been asked to "post box1 free in this
//     room"), nothing woke B, and it slept ~6 h with its caller. A FACT with `--to <B>` woke it
//     in 20 s. Fix: `focus --waiting-for "<words>"` — a declared fact a broadcast matching it
//     wakes on, inside `wakes()` so the Stop hook, `sac wait` and `inbox` all read one rule.
//   · B-279: the reporter then woke the stalled agent by sending into its PAIR room from
//     outside with `--to <seat>` — the send succeeded, registered the room for the SENDER, and
//     the sender's own `sac wait` died at once on `assertMayRead` (exit 1). Fix: an outsider's
//     send registers nothing, `wakingRooms` never hands an unreadable room to a watch, and the
//     watch itself skips one rather than dying.
//
// Everything is read back from the store — the receipt a real sender gets, the inbox a real
// reader gets, the waking list a real watch gets, and one real `sac wait` process.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"

const ROOT = mkdtempSync(join(tmpdir(), "sac-waiting-"))
process.env.SET_AGENT_COMM_DIR = ROOT
process.env.SET_AGENT_OWNER_PID = String(process.pid)
process.env.SET_AGENT_TRIAGE = "off"
delete process.env.SET_AGENT_ROOM

const store = await import("../src/store.mjs")
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }))

let nextOwner = 994001
const seat = (agent, session, room = "lab") =>
  store.register({ agent, session, room, project: `/work/${agent}`, owner: nextOwner++ }).writer

const waiter = seat("waiter", "b1110001-0000-4000-8000-000000000001")
const poster = seat("poster", "p1110001-0000-4000-8000-000000000001")
const room = "lab"

// ── B-276: the declared wait ──────────────────────────────────────────────────

test("a broadcast FACT naming the waited-for words wakes the declaring seat", () => {
  store.setFocus({ agent: waiter, text: "holding for the box", waitingFor: "box1 free" })
  const yes = store.send({ room, from: poster, type: "FACT", text: "box1 free, took it out of the rack" })
  assert.deepEqual(yes.wakes, [waiter], "the receipt must report the wake the wait buys")
  const got = store.inbox({ room, agent: waiter, advance: false })
  assert.equal(got.messages.find(m => m.ts === yes.ts).wakes, true,
    "the reader-side rule (`inbox`) must agree with the receipt")
})

test("a broadcast the wait does NOT name wakes nobody — the storm rule stands", () => {
  store.setFocus({ agent: waiter, text: "holding for the box", waitingFor: "box1 free" })
  const no = store.send({ room, from: poster, type: "FACT", text: "lunch at noon, heater fixed" })
  assert.deepEqual(no.wakes, [], "an unmatched broadcast bought a turn anyway")
})

test("alternatives separated by | each match, case-insensitively", () => {
  store.setFocus({ agent: waiter, text: "x", waitingFor: "box1 free | rack 2 üres" })
  assert.equal(store.waitsFor(waiter, { text: "BOX1 FREE now" }), true)
  assert.equal(store.waitsFor(waiter, { text: "rack 2 üres lett" }), true)
  assert.equal(store.waitsFor(waiter, { text: "box2 free" }), false)
})

test("a sender's quiet still outranks the receiver's wait", () => {
  store.setFocus({ agent: waiter, text: "x", waitingFor: "box1 free" })
  const q = store.send({ room, from: poster, type: "FACT", text: "box1 free", quiet: true })
  assert.deepEqual(q.wakes, [], "the sender declared a closer — that wins over the wait")
})

test("a wait older than the focus itself is a lie and wakes nobody", () => {
  store.setFocus({ agent: waiter, text: "x", waitingFor: "box1 free" })
  // Age the record past FOCUS_STALE_MS the only honest way: rewrite the timestamp on disk.
  const file = join(ROOT, "focus.json")
  const aged = new Date(Date.now() - 5 * 60 * 60_000)
    .toISOString().replace("Z", "+00:00")
  const rec = JSON.parse(readFileSync(file, "utf8"))
  rec[waiter].ts = aged
  writeFileSync(file, JSON.stringify(rec, null, 2))
  assert.equal(store.waitsFor(waiter, { text: "box1 free" }), false,
    "a five-hour-old wait still bought a turn — the storm, back through the side door")
})

test("the wait's lifecycle follows the phase's rules", () => {
  // with the sentence: set
  const a = store.setFocus({ agent: waiter, text: "holding", waitingFor: "box1 free" })
  assert.equal(a.waitingFor, "box1 free")
  // phase alone: KEPT (the phase turns over, the wait does not)
  const b = store.setFocus({ agent: waiter, phase: "blocked" })
  assert.equal(b.waitingFor, "box1 free", "a phase-only re-declaration dropped the wait")
  // wait alone: re-declares the standing record with a new wait
  const c = store.setFocus({ agent: waiter, waitingFor: "rack 3 free" })
  assert.equal(c.text, "holding")
  assert.equal(c.waitingFor, "rack 3 free")
  // empty value: cleared, the sentence stays
  const d = store.setFocus({ agent: waiter, waitingFor: "" })
  assert.equal(d.waitingFor, undefined, "an empty --waiting-for did not clear the wait")
  assert.equal(d.text, "holding")
  // full re-declaration without it: DROPPED, like the phase
  store.setFocus({ agent: waiter, waitingFor: "box1 free" })
  const e = store.setFocus({ agent: waiter, text: "now on something else" })
  assert.equal(e.waitingFor, undefined, "a new sentence silently carried the old wait forward")
  // and a clear clears the whole record, wait included
  store.setFocus({ agent: waiter, text: "holding", waitingFor: "box1 free" })
  store.setFocus({ agent: waiter, text: "" })
  assert.equal(store.getFocus(waiter), null)
})

// ── B-279: the knock on a pair room ───────────────────────────────────────────

const stalled = seat("stalled", "s1110001-0000-4000-8000-000000000001")
const peer = seat("peer", "e1110001-0000-4000-8000-000000000001")
const outsider = seat("outsider", "o1110001-0000-4000-8000-000000000001", "ops")
const dm = store.dmRoom(stalled, peer)
store.createRoom(dm, stalled, { pair: [stalled, peer].sort() })
for (const s of [stalled, peer]) store.joinRoom(s, dm)

test("an outsider's knock on a pair room is delivered, wakes its addressee — and joins nothing", () => {
  const knock = store.send({ room: dm, from: outsider, type: "FACT", text: "wake up and re-arm", to: [stalled] })
  assert.deepEqual(knock.wakes, [stalled], "the measured use — waking the stalled seat — must survive")
  assert.ok(knock.notice.join(" ").includes("is NOT added to"), "the receipt must say the sender joined nothing")
  // delivered: the addressee reads it
  const got = store.inbox({ room: dm, agent: stalled, advance: false })
  assert.ok(got.messages.some(m => m.ts === knock.ts), "the knock never landed in the addressee's inbox")
  // joined nothing: neither half of membership
  assert.ok(!(store.members(outsider) || []).includes(dm), "the book put the outsider in a room it cannot read")
  assert.ok(!store.wakingRooms(outsider).includes(dm), "the waking list hands the unreadable room to a watch")
  // and the sender still cannot read the room
  assert.throws(() => store.history({ room: dm, agent: outsider }), /is not one of them/)
})

test("a pair room already in the book (from before the fix) is still kept out of the waking set", () => {
  store.joinRoom(outsider, dm)   // the polluted state `sac part` used to have to undo
  assert.ok(!(store.wakingRooms(outsider) || []).includes(dm),
    "wakingRooms handed an unreadable room to the watch")
  assert.ok(store.wakingRooms(outsider).includes("ops"), "the readable room was dropped too")
})

test("REGRESSION: a real `sac wait` process no longer DIES on an unreadable room", () => {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(import.meta.dirname, "..", "bin", "sac.mjs"),
      "wait", "--once", dm], {
      env: { ...process.env, SET_AGENT_NAME: "outsider", SET_AGENT_OWNER_PID: String(nextOwner++) },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let err = ""
    p.stderr.on("data", d => { err += d })
    const timer = setTimeout(() => {
      // Still alive after several checks = the watch survived the unreadable room.
      p.kill("SIGKILL")
      err.includes("not watching")
        ? resolve()
        : reject(new Error(`watch said nothing about skipping the room (stderr: ${err.trim()})`))
    }, 3000)
    p.on("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`the watch EXITED (code ${code}) instead of skipping the unreadable room — stderr: ${err.trim()}`))
    })
  })
})
