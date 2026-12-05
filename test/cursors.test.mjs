// The read cursors stay BOUNDED and stay CHEAP to read. Measured 2026-12-05: `cursors.json` at
// 17 MB, 16,135 keys (one per room per session ever opened), re-parsed by every `sac wait` for
// every room on every 5 s check — 30 watches at 324% CPU together. Every case reads the file back.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = mkdtempSync(join(tmpdir(), "sac-cursors-"))
process.env.SET_AGENT_COMM_DIR = ROOT
process.env.SET_AGENT_OWNER_PID = "0"
const store = await import("../src/store.mjs")
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }))

const cursors = () => JSON.parse(readFileSync(join(ROOT, "cursors.json"), "utf8"))

test("a forgotten seat's cursor is FOLDED into its project's #retired record, a registered one kept", () => {
  const room = "fold"
  // A stranger writes; three sessions of project `p` read up to different points.
  store.send({ room, from: "w#11111111", type: "FACT", text: "one" })
  store.send({ room, from: "w#11111111", type: "FACT", text: "two" })
  store.register({ agent: "p", session: "aaaaaaaa-0000", room, writer: "p#aaaaaaaa" })
  store.register({ agent: "p", session: "bbbbbbbb-0000", room, writer: "p#bbbbbbbb" })
  store.register({ agent: "p", session: "cccccccc-0000", room, writer: "p#cccccccc" })
  store.inbox({ room, agent: "p#aaaaaaaa", limit: 1 })   // read "one"
  store.inbox({ room, agent: "p#bbbbbbbb" })             // read both
  store.inbox({ room, agent: "p#cccccccc", limit: 1 })   // read "one"
  const furthest = cursors()[`${room}::p#bbbbbbbb`]["w#11111111"]

  // The registry forgets b and c (as `capDeadSeats` / `pruneSeats` would); a stays.
  const regPath = join(ROOT, "registry.json")
  const reg = JSON.parse(readFileSync(regPath, "utf8"))
  delete reg.agents.p.seats["p#bbbbbbbb"]
  delete reg.agents.p.seats["p#cccccccc"]
  writeFileSync(regPath, JSON.stringify(reg))

  const dry = store.pruneCursors({ dry: true })
  assert.equal(dry.folded, 2)
  assert.ok(cursors()[`${room}::p#bbbbbbbb`], "a dry run wrote the file")

  const r = store.pruneCursors()
  assert.equal(r.folded, 2)
  const c = cursors()
  assert.equal(c[`${room}::p#bbbbbbbb`], undefined)
  assert.equal(c[`${room}::p#cccccccc`], undefined)
  assert.ok(c[`${room}::p#aaaaaaaa`], "a seat the registry still holds lost its cursor")
  assert.equal(c[`${room}::p#retired`]["w#11111111"], furthest, "the fold must keep the FURTHEST read")
  assert.equal(store.pruneCursors().folded, 0, "a second pass found something to fold again")
})

test("after the fold a NEW session of the project starts where the project had read — no storm", () => {
  const room = "fold"
  // `register` seeds the newcomer's cursor (`seedCursor`).
  store.register({ agent: "p", session: "dddddddd-0000", room, writer: "p#dddddddd" })
  // Seeded from the furthest read, which now lives only in `#retired`: nothing from the stranger
  // is unread for the newcomer.
  const r = store.inbox({ room, agent: "p#dddddddd", advance: false })
  assert.equal(r.messages.filter(m => m.from === "w#11111111").length, 0,
    "the folded cursor was not honoured — a new session sees the room's history as unread")
  assert.equal(store.lastReads("p")[room], cursors()[`${room}::p#retired`]["w#11111111"])
})

test("a bare project seat, a remote seat and the #retired record are never folded", () => {
  const room = "keep"
  store.send({ room, from: "x#22222222", type: "FACT", text: "hi" })
  store.inbox({ room, agent: "bare" })
  store.inbox({ room, agent: "app@mac#33333333" })
  store.pruneCursors()
  const c = cursors()
  assert.ok(c[`${room}::bare`])
  assert.ok(c[`${room}::app@mac#33333333`])
})

test("a non-advancing inbox sees a cursor moved by another call — the shared parse is re-read", () => {
  const room = "fresh"
  store.send({ room, from: "s#44444444", type: "FACT", text: "a" })
  store.send({ room, from: "s#44444444", type: "FACT", text: "b" })
  const seat = "q#55555555"
  assert.equal(store.inbox({ room, agent: seat, advance: false }).messages.length, 2)
  store.inbox({ room, agent: seat, limit: 1 })   // advances past "a" — a new file version
  assert.deepEqual(store.inbox({ room, agent: seat, advance: false }).messages.map(m => m.text), ["b"],
    "a stale parse of cursors.json answered — what was read is reported unread")
})

test("`maybePruneCursors` runs at most once per interval", () => {
  assert.ok(store.maybePruneCursors({ everyMs: 3600_000 }), "the first pass did not run")
  assert.equal(store.maybePruneCursors({ everyMs: 3600_000 }), null, "a second pass inside the hour ran")
  assert.ok(statSync(join(ROOT, "cursors.pruned")).size > 0)
})
