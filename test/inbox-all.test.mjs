// AN `inbox` THAT NAMES NO ROOM READS EVERY ROOM THAT CAN WAKE THE SEAT — `store.inboxAll`.
//
// ⚠ Measured 2026-11-30, from a set-watchdog wake-storm finding (10 bus wakes in 120 min on a
// consumer project's coordinator seat). One of those wakes was spent twice: the watch woke the
// seat for an entry in a seat DM, the agent read only its main room — `sac inbox` took exactly one
// room and its own loop over a hand-written room list had no seat DMs in it — and the Stop hook
// held the turn for the same entry six minutes later. The same morning this project's desk called
// the MCP `inbox` with no room and got the one ordinary room back with `unreadWaking: 0`, while
// the REQUEST that had started it sat in a project room. Both faces are pinned here, each the way
// it runs: the core in-process, the MCP server over a real client, the CLI as a spawned process.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = mkdtempSync(join(tmpdir(), "sac-inbox-all-"))
process.env.SET_AGENT_COMM_DIR = ROOT
process.env.SET_AGENT_OWNER_PID = String(process.pid)
process.env.SET_AGENT_TRIAGE = "off"
delete process.env.SET_AGENT_ROOM

const store = await import("../src/store.mjs")
const { createMcpServer } = await import("../src/tools.mjs")
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")

const CLI = new URL("../bin/sac.mjs", import.meta.url).pathname

let nextOwner = 991001
const seat = (agent, session, room = "lobby") =>
  store.register({ agent, session, room, project: `/work/${agent}`, owner: nextOwner++ }).writer

/** A seat in an ordinary room, and a REQUEST for it waiting in the room between two projects. */
function setup(name) {
  const desk = seat(name, null)
  const peer = seat(`${name}-peer`, `${name.slice(0, 4).padEnd(4, "x")}0001-0000-4000-8000-000000000001`)
  const { room } = store.openProjectRoom(peer, name)
  const sent = store.send({ room, from: peer, type: "REQUEST", text: "please look at this", to: [name] })
  return { desk, peer, room, ts: sent.ts }
}

test("the core: every waking room in one read, each entry tagged with its room", () => {
  const { desk, room, ts } = setup("desk-core")
  const rooms = store.wakingRooms(desk, ["lobby"])
  assert.ok(rooms.includes(room), "the project room is one of the rooms that can wake the seat")
  // The miss, as it was measured: the ordinary room alone has nothing owed.
  assert.equal(store.inbox({ room: "lobby", agent: desk, advance: false }).unreadWaking, 0)

  const all = store.inboxAll({ agent: desk, rooms, advance: true })
  assert.equal(all.unreadWaking, 1)
  const got = all.messages.find(m => m.ts === ts)
  assert.ok(got, "the REQUEST in the project room is delivered")
  assert.equal(got.room, room)
  assert.deepEqual(all.rooms.map(r => r.room), [room], "only rooms with something unread are reported")
  // …and it was a delivery: the cursor moved, so nothing announces it again.
  assert.equal(store.inbox({ room, agent: desk, advance: false }).unread, 0)
})

test("MCP: `inbox` with no room returns the REQUEST waiting outside the default room", async () => {
  const { desk, room, ts } = setup("desk-mcp")
  const server = createMcpServer(() => {
    const mine = store.wakingRooms(desk, ["lobby"])
    const plain = mine.filter(r => !store.projectPairOf(r))
    return { agent: desk, room: plain.length === 1 ? plain[0] : null, rooms: mine }
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "t", version: "0" })
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const res = await client.callTool({ name: "inbox", arguments: {} })
    const out = JSON.parse(res.content[0].text)
    assert.equal(out.unreadWaking, 1, "before the fix: the default room alone, unreadWaking 0")
    assert.equal(out.messages.find(m => m.ts === ts)?.room, room)
    // A named room still reads that room only.
    const one = JSON.parse((await client.callTool({ name: "inbox", arguments: { room: "lobby" } })).content[0].text)
    assert.equal(one.room, "lobby")
  } finally {
    await client.close()
  }
})

test("CLI: `sac inbox` with no room prints the entry from every room it is in", () => {
  const { room } = setup("desk-cli")
  const env = { ...process.env, SET_AGENT_COMM_DIR: ROOT, SET_AGENT_NAME: "desk-cli", SET_AGENT_ROOM: "lobby" }
  delete env.CLAUDE_CODE_SESSION_ID
  const r = spawnSync(process.execPath, [CLI, "inbox"], { env, encoding: "utf8" })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, new RegExp(`=== ${room} — 1 unread, 1 owed a turn`))
  assert.match(r.stdout, /please look at this/)
  const again = spawnSync(process.execPath, [CLI, "inbox", "--mine"], { env, encoding: "utf8" })
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /no new messages in \d+ rooms?/)
})
