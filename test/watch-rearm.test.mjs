// A watch the window already runs is not armed again by the SessionStart note.
//
// Why its own file: set-watchdog finding 9345cf6564421472, 2026-12-03 — a coordinator seat "woken
// 18x in 120 min". Most of the 18 were real mail, but one was manufactured here: an automatic
// `/clear` fired SessionStart, the note said "START YOUR INBOX WATCH", the agent armed one,
// `claimWatch` stopped the pre-clear watch of the same window, and that watch's exit was a task
// notification carrying nothing — a whole turn, on every clear and every compact. The tests spawn
// the REAL hook and a REAL `sac wait`, because the rule is about a live process and a printed line.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn, spawnSync } from "node:child_process"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = mkdtempSync(join(tmpdir(), "sac-rearm-"))
const SAC = join(HERE, "..", "bin", "sac.mjs")
const START = join(HERE, "..", "hooks", "session-start.mjs")
const WINDOW = 900021
const OTHER_WINDOW = 900022

process.env.SET_AGENT_COMM_DIR = ROOT
process.env.SET_AGENT_OWNER_PID = "0"
const store = await import("../src/store.mjs")
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }))

const env = (session, window) => ({
  ...process.env, SET_AGENT_COMM_DIR: ROOT, SET_AGENT_ROOM: "team", SET_AGENT_NAME: "web-app",
  CLAUDE_CODE_SESSION_ID: session, SET_AGENT_OWNER_PID: String(window), SET_AGENT_HEADLESS: "0",
  // No doorbell of the session running the tests: a ringable socket drops the watch line.
  CLAUDE_CODE_MESSAGING_SOCKET: "",
})
const note = (session, window) => {
  const out = spawnSync(process.execPath, [START], {
    env: env(session, window), encoding: "utf8",
    input: JSON.stringify({ cwd: "/x", session_id: session }),
  }).stdout || "{}"
  return JSON.parse(out).hookSpecificOutput?.additionalContext || ""
}
const seatOf = session => Object.keys(JSON.parse(readFileSync(join(ROOT, "registry.json"), "utf8")))
  .find(k => k.startsWith("web-app#") && k.endsWith(session.slice(0, 8))) ||
  `web-app#${session.slice(0, 8)}`
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const aWatch = async () => {          // a real `sac wait` process — it only has to exist and look right
  const p = spawn(process.execPath, [SAC, "wait", "no-such-room"],
    { stdio: "ignore", env: { ...process.env, SET_AGENT_COMM_DIR: ROOT } })
  for (let i = 0; i < 80 && !alive(p.pid); i++) await sleep(50)
  return p
}

test("after a clear, a window whose watch is still running is told NOT to arm another", async (t) => {
  const session = "aaaa1111-0000-0000-0000-000000000000"
  note(session, WINDOW)                                   // the first start: seat exists
  const seat = seatOf(session)
  const w = await aWatch()
  t.after(() => w.kill("SIGKILL"))
  store.claimWatch({ seat, rooms: ["team"], pid: w.pid, owner: WINDOW })

  const text = note(session, WINDOW)                      // the clear: same window, same seat
  assert.match(text, /ALREADY RUNNING/, "the note did not see the running watch")
  assert.match(text, new RegExp(`pid ${w.pid}`), "the note did not name the running watch")
  assert.doesNotMatch(text, /START YOUR INBOX WATCH/,
    "the note still asks for a new watch — arming it stops the old one, whose exit is an empty turn")
  assert.match(text, /wait --once/, "the re-arm command for after it exits is gone")
  assert.ok(alive(w.pid), "the hook itself touched the running watch")
})

test("REGRESSION: a watch of ANOTHER window does not suppress the arm line", async (t) => {
  const session = "bbbb2222-0000-0000-0000-000000000000"
  note(session, WINDOW)
  const seat = seatOf(session)
  const w = await aWatch()
  t.after(() => w.kill("SIGKILL"))
  store.claimWatch({ seat, rooms: ["team"], pid: w.pid, owner: OTHER_WINDOW })

  // A resume is a new claude process: the old watch's notifications go to a window that is gone.
  const text = note(session, WINDOW)
  assert.match(text, /START YOUR INBOX WATCH/, "a different window's watch was taken for this one's")
  assert.doesNotMatch(text, /ALREADY RUNNING/)
})

test("REGRESSION: a claim whose watch has exited still gets the arm line", async () => {
  const session = "cccc3333-0000-0000-0000-000000000000"
  note(session, WINDOW)
  const seat = seatOf(session)
  const w = await aWatch()
  store.claimWatch({ seat, rooms: ["team"], pid: w.pid, owner: WINDOW })
  w.kill("SIGKILL")
  for (let i = 0; i < 80 && alive(w.pid); i++) await sleep(50)

  const text = note(session, WINDOW)
  assert.match(text, /START YOUR INBOX WATCH/, "a dead watch was reported as running — a seat nobody watches")
  assert.doesNotMatch(text, /ALREADY RUNNING/)
})
