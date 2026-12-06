# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install                       # one runtime dep: @modelcontextprotocol/sdk
npm test                          # node --test test/*.test.mjs + smoke-mcp + demo/smoke + demo/smoke-remote

node --test test/store.test.mjs                       # one file
node --test --test-name-pattern="lost update"         # one test
node test/smoke-mcp.mjs                               # MCP round trip over a real stdio server
npm run demo:smoke                                    # harness + fake `claude`, free

npm run http                      # HTTP transport, 127.0.0.1:7510/mcp/<agent>
RELAY_SECRET=… npm run relay      # the relay, PORT 7511
npm run demo                      # LIVE run: real `claude -p` sessions, ~$3 and ~30 min
npm run live                      # LIVE acceptance: kept-alive `claude -p` sessions (LIVE_MODEL, default haiku), ~1 min
```

`npm run demo` / `demo:remote` spend real money and take half an hour. Use `npm run demo:smoke`
for anything about the harness itself; the live runs only answer "will six real sessions actually
write that way", which no unit test can.

The relay tests (`test/relay.test.mjs`, `test/security.test.mjs`) spawn a real relay process and
talk HTTP to it; they need free ports and a few seconds.

## Architecture

One core, several thin faces. Everything that touches state goes through `src/store.mjs`; nothing
else is allowed to know the on-disk layout.

```
src/store.mjs     the core: registry + channel. ZERO runtime deps, fully SYNCHRONOUS —
                  hooks and cron import it where there is no node_modules and no event loop.
src/tools.mjs     the MCP tool definitions + handlers, transport-independent
src/stdio.mjs     transport 1 (DEFAULT): identity = cwd, unforgeable
src/http.mjs      transport 2: identity = URL path (/mcp/<agent>) + a per-agent token
                  (`sac http-token`) — WITHOUT one, any local process may connect as any agent
bin/sac.mjs       the CLI on the same core, so CLI and MCP cannot drift apart
hooks/*.mjs       session-start (check in + watchPaths) and stop (block on unread mail).
                  Both go SILENT for a headless `claude -p` — see `store.headless`
src/bridge.mjs    the remote leg, client half: push/pull, remote↔local name translation
src/relay.mjs     the remote leg, server half: stateless, in-memory, HMAC tokens
src/crypto.mjs    AES-256-GCM room encryption + stateless token signing
src/triage.mjs    the letterbox: a cheap model deciding whether an entry is worth a turn
src/policy.mjs    the authorization layer's evaluator — PURE, no I/O but reading the policy
                  file. Four verdicts: serve / gate / wake / deny. Nothing calls it yet
src/doorbell.mjs  the doorbell's I/O: one line into a session's own inbox socket (async, so it
                  stays out of the synchronous core, which only decides and records)
hooks/watch-guard.mjs  PreToolUse on Monitor: declines an inbox watch where the doorbell works
```

State lives outside the repo, in `$SET_AGENT_COMM_DIR` (default
`~/.local/share/set-agent-comm/`): `registry.json`, `cursors.json`, `nudges.json`, `focus.json`,
`relays.json` (mode 600 — device tokens and room keys), `aliases.json` (the name book),
`doorbells/<seat>.json` (socket, mode, inbound policy — one writer: that seat's hooks),
`said/<seat>.json` (mode 600 in a 700 directory — the tail of the seat's last turn, for the
letterbox; a piece of a private transcript, so it keeps the transcript's permissions),
`rung/<seat>.jsonl` (ring marks), and `channels/<room>/<seat>.md`.

### Invariants — breaking any of these reintroduces a measured failure

- **One file, one writer, append-only.** A seat writes only its own `channels/<room>/<seat>.md`
  and reads the others'. No lockfile: a dead session's lock would stay stuck forever.
- **`from` and the timestamp are server-side.** The model never supplies either. Timestamps carry
  millisecond resolution and a local offset; sorting is by real time (`byTime`), not by string.
- **`isForMe` ≠ `wakes`.** Delivery is cheap, a wake-up is a whole expensive turn. `wakes()` in
  `store.mjs` is the single rule the Stop hook, `sac wait` and `inbox` all read; do not
  re-implement it at a call site.
- **Nothing but `inbox` advances the cursor.** Hooks and `sac wait` pass `advance: false`. A
  notification is not a delivery.
- **The rooms that WAKE a seat come from the seat's own book, never from the environment**
  (`store.wakingRooms`): configured ∪ declared, minus what it has `part`ed, re-read on every check.
  Measured 2026-08-19: a room joined mid-session was watched by nothing — the Stop hook iterated
  `SET_AGENT_ROOM` and `sac wait` resolved its list once, at arm time — while `send` reported that
  it woke the seat. The one exception is an explicit room list argued to `sac wait`, which means
  exactly those rooms; that is why the SessionStart note passes the rooms in the ENVIRONMENT and
  leaves the argument list empty.
- **A seat name is a complete address** (`store.resolveRoom`, one rule, both faces). An addressee
  reachable in exactly one of your rooms names that room; in several, you are asked; in none, the
  refusal says which room that seat IS in. A room chosen for you is always reported back, because
  the room decides who may read the entry.
- **The letterbox fails OPEN, the safety net fails CLOSED** (`triage.mjs`). Missing a message is
  the failure this project exists to prevent; a needless turn merely costs one. The net is the
  opposite: a net that guesses yes rebuilds the storm it was added to catch.
- **Never `mkdirSync(…, { recursive: true })` — `store.ensureDir` instead.** Node's version
  creates the missing parent and retries the leaf, counting the parent's `EEXIST` as success, so
  where the leaf's `ENOENT` is permanent while the parent exists (procfs) it retries *forever*,
  inside node. Measured 2026-08-09: a `heartbeat.mjs` burning a whole core for 6h09m, orphaned by
  the test run that spawned it. A synchronous loop in a C++ builtin cannot be caught, timed out,
  or defended against by the hook's own `try`/`catch`.
- **One seat, one watch, and the NEW one wins** (`store.claimWatch`). Measured 2026-08-27: 19 live
  `sac wait` processes held by EIGHT sessions — one session had five, all on the same rooms. The
  "die with the session" guard could not see it: it watches for reparenting, and every one of
  those sessions was alive. It cost 2.31 GB of RSS and 24 of the 380 deliveries in the ledger —
  the same entry announced twice by two watchers of one seat. (The larger share of the 67 total
  duplicates, 44, is a different thing and NOT a fault: `announced → blocked`, the Stop hook
  catching what the Monitor announced and the agent did not read. See the invariant below.)
  The newer process
  keeps the claim because the harness reads the Monitor it armed LAST. Not a lock (see the top of
  `store.mjs`): a claim whose pid is gone is simply overwritten. The stamp is checked against the
  live argv before any signal — a pid is a reusable number, and the alternative is SIGTERM to a
  stranger.
- **A watch may not outlive its own code.** `sac wait` records `store.sourceStamp()` at start-up
  and, when the sources move (once the edit has SETTLED for 30 s, or a restart storm follows
  a `git checkout`), RE-EXECUTES IN PLACE (`process.execve`, 2026-11-07): same pid, same parent,
  same stdout, new code, nothing printed — every edit used to stop every session's watch on the
  machine, each stop a whole turn spent re-arming it. Only where `execve` is missing or the new
  code does not load does it fall back to the old exit with an actionable re-arm line
  (`SET_AGENT_WATCH_REEXEC=0` forces that; `persistent: true` was measured NOT to re-arm). This is the rule under
  "restart what polls" below, made mechanical, because the cost of forgetting it is not a stale
  feature but a corrupt append-only log. There is a 12-hour age cap too
  (`SET_AGENT_WATCH_MAX_HOURS`, `0` = off): a watcher drifts from ~50 MB to 161-195 MB over 20
  hours. An MCP server cannot restart itself, so it says so in the tool result instead
  (`tools.mjs`) — the only channel it has.
- **A seat that is MID-TURN is not woken — it is let finish** (`store.seatBusy`, applied in
  `sac wait` and nowhere else). Measured 2026-08-27: of 380 deliveries, 44 were the same entry
  announced by the Monitor and then blocked on by the Stop hook a median of 119 s later — all 44
  in that order. The Monitor's was the expensive one: 55% of all deliveries land more than five
  minutes after the previous one, i.e. into a cold context, while a Stop hook lands in a loaded
  one. So while the heartbeat's `lastSeen` is fresh (90 s, `SET_AGENT_BUSY_MS`), the watcher says
  nothing and lets the Stop hook deliver.
  ⚠ **A DELAY, NEVER A DROP**, and the two things that keep it one: it sits ABOVE `shouldNudge`,
  so no nudge is spent (a nudge burned during the hold would mean silence after the seat goes
  quiet), and a DIRECT address (`triage.isDirect`) is never held — someone typed that seat name,
  and there a delay is the expensive mistake. It is bounded by the beat itself: ~90 s after the
  last tool call the seat is announced to normally.
- **The watch is a background shell, never a Monitor** (`hooks/watch-guard.mjs`, 2026-11-21). A
  Monitor dies after at most 30 minutes (the harness dropped `persistent`) and every expiry is a
  turn re-reading the whole context; the guard declines a Monitor of `sac wait` and hands over
  `Bash({ …sac wait --once, run_in_background: true })`, which wakes the session only when it exits
  on an entry worth a turn. It superseded "a re-arm only while the seat waits on an answer"
  (`store.awaitingReply`, 2026-11-08): measured the evening it went, a seat with five "open"
  REQUESTs — two answered without `re:` — re-armed four times in a row. Under the background shell
  the watch's parent is a `bash -c` wrapper, so `sac wait` also watches the owning `claude` pid. A
  watch replaced by a newer one says "do NOT start another" — its exit wakes the session too.
- **The Stop hook narrows only while a watch runs** (`hooks/stop.mjs`, `store.watchLive`,
  2026-11-21). With a live watch, only an unread QUESTION/REQUEST addressed to the seat holds the
  turn; without one, every `wakes` entry still does (once), because nothing else would announce a
  broadcast. A turn ending on an `ALL DONE:` / `NEED INPUT:` line is never held, and that check
  runs before `shouldNudge`, so the nudge is not spent. No focus nag — the SessionStart note asks.
- **Without a watch, a FACT or an ANSWER holds a turn only if it is new and worth it**
  (`hooks/stop.mjs`, `store.wasAnnounced`, 2026-12-06). Measured that day: a seat with a
  383,000-token context was held on an ANSWER its own watch had announced 54 minutes earlier — 269
  of 1,118 Stop-hook holds in 30 days were on an already-announced entry. So an ANSWER/FACT the
  seat's own watch announced is not held on again, and any other is put to the letterbox first
  (`triage.triage`, the same three exemptions: this seat named alone, a sibling, a reply to its own
  entry). ⚠ A QUESTION or REQUEST is put to neither — it owes an answer. ⚠ No verdict is a HOLD
  (the letterbox's fail-open direction), and the hook's own deadline is short
  (`SET_AGENT_STOP_TRIAGE_MS`, 8 s): a hook the harness gives up on prints nothing, which is the
  one way this could fail closed. Back-tested on those 30 days: 120 holds gone, 165 weighed, 589
  QUESTION/REQUEST and 134 direct/sibling/reply untouched. The re-arm reminder that used to ride
  on that second hold is now in the watch's own announcement line.
- **The letterbox is told three things the store knows and a model cannot infer**
  (`triage.context`, 2026-12-06): what the seat LAST SAID (`store.lastSaid` — the tail of its last
  turn, saved by the Stop hook into the owner-only `said/<seat>.json`), what it is WAITING ON
  (`store.awaitingReply`; an empty list is stated as a fact, a failed read is not), and WHOSE entry
  a reply answers (`store.askerOf`: a still-open sibling, a closed one, another project). A closed
  sibling is never ruled out by rule — its successor is a new seat and may be the only reader left.
  Live corpus (`node test/triage-corpus.mjs 3 context`): 18/24 without the facts, 24/24 with.
- **What the configuration put a seat in, the configuration takes it out of** (`store.dropUnconfigured`,
  `members.json` `seeded`, 2026-11-08). Only rooms a hook registered FROM CONFIG are dropped when the
  configuration stops naming them — never a hand join, an invite or a relation room, and never onto
  `left`. A record from before `seeded` loses nothing (a guess would be a lost join); `sac doctor`
  shows such leftovers instead.
- **The doorbell decides from the RECORD, never by trying** (`store.ringable`, 2026-10-19,
  `docs/native-messaging.md`). A line posted into a bypass-mode session's socket is HELD — a dialog
  in somebody's window, then dropped — so a seat is rung only when what its own hooks recorded says
  it would be delivered: an explicit `crossSessionInbound: accept`, or a mode in `RINGABLE_MODES`.
  A sender-asserted mode does not release a hold (measured) and must not be tried. Only a direct
  address or a pair room is rung; a broadcast stays with the letterbox. The ring is a POINTER (who,
  room, first line, "read it with `inbox`") with no `from` reply address, so the answer stays on the
  bus. It does not spend the Stop hook's nudge.
- **`rung/<seat>.jsonl` is the one file here with several appenders** — a ring is written by the
  SENDER, and `stats/` must keep its one writer. One short line per append (O_APPEND, atomic below
  PIPE_BUF), never rewritten but by the half-trim. `sac wait` skips an entry rung to its seat.
- **A name resolves to ONE seat, and says so** (`store.resolveAddressees`). Order: an existing
  seat/project (or `@device` form) untouched → alias → Fleet label. Several live windows behind
  one name are refused with the list, never fanned out; every rewrite is reported in `resolved`.
  Fleet's roster is read-only and optional — its absence costs labels, never a working address.
- **A closer is declared by the SENDER, in the BODY** (`store.QUIET_MARK`, 2026-11-28): `quiet` on a
  FACT/ANSWER wakes nobody, even in a pair or project room, and is refused on a QUESTION/REQUEST. It
  is a first body line, never a header token — `ENTRY_HEADER` ends in `\s*$`, so a grown header is
  folded into the previous entry by every reader built before it (a long-lived MCP server) and lost.
  Likewise an entry the seat has already answered (`re:` in its own file) stops `wakes` in `inbox`.
- **`owner` is the human, never a seat** (`store.isOwner`, 2026-10-19). It is exempt from the
  participant check, ignored by `isForMe` (so it wakes nobody and is never rung), and an entry to it
  is OPEN until something in the room answers it with `re:` — one rule, no second store
  (`sac owner`, schema `sac.owner/1`, the only thing set-core's Fleet reads). A close is written AS
  `owner` and must not `register` it, or the person becomes a seat that collects wake decisions.
  The bridge sends a bare `owner` as `owner@<namespace>` — on the other machine `owner` is THEIR person.
- **No machine path in a TRACKED file** (`store.portableHook`, 2026-11-07). `sac install` writes a line
  that finds `sac` at run time (PATH, then `~/.local/bin`); the interpreter and the checkout are
  named only in the machine's own launcher (`sac setup`). The old line spelled out `process.execPath`,
  and every project that removed it from a tracked file lost its hooks — 5 of 10 in one family. Still
  never a bare `node` anywhere: hooks do not run in an interactive shell.
- **A plugin's hook stands down where the project wires its own** (`--from-plugin`,
  `store.projectWiresHook`). Two copies of one hook nudge twice and race on the registry.
- **A room between two projects** (`store.projectRoom`, `dm-<a>--<b>`, `pair` + `projects: true`):
  membership DERIVED from the project, never enrolled; an unaddressed entry is addressed to the
  other project (`addressedIn`) and then takes the ordinary rule — not the seat-pair "everything
  wakes". `resolveRoom` sends a one-project (or one-seat) address there whenever no room is named — even where a
  mixed room reaches the addressee (2026-11-08) — except toward a seat DM the sender opened; local projects only.
- **A watch's check reads shared state ONCE per file version, and `cursors.json` stays bounded**
  (`store.readJsonShared`, `store.pruneCursors`, 2026-12-05). Measured: 30 `sac wait` at 324% CPU,
  load 82 — `cursors.json` at 17 MB (one key per room per session ever), parsed per room per 5 s
  check. Read-only paths reuse the parse while inode/mtime/size are unchanged (never mutate what
  they get); cursors of seats the registry dropped are FOLDED into `<room>::<project>#retired`
  (per-writer max, so `seedCursor` and `lastReads` answer as before), at most hourly from a
  watch's start-up and on `sac prune`. And one check runs at a time — a call mid-check asks for
  one more pass, never a parallel one.
- **Names from the network become file names.** `assertSafeWriter` / `assertSafeTs` are enforced
  by the relay *and*, independently, by the receiver.

### Seats

A seat is `<project>#<session-id-prefix>` — the project comes from the cwd (or `SET_AGENT_NAME`),
the session from `CLAUDE_CODE_SESSION_ID`. But the *window* is identified by the owning `claude`
process (`ownerPid`), because the MCP server and the SessionStart hook can be handed two different
session ids for one window. `claimSeat` may create a seat; a hook that only looks uses `seatOf`.
Remote seats carry a device: `web-app@macmini#3f9c1a20`, and `bridge.mjs` translates that name
back into the target machine's local form as the entry lands.

### Liveness is fed by a hook, and three-state

`seatState` answers `true` / `null` / `false`, and **`null` means "we do not know", not "dead"** —
never collapse the two, in code or on a screen. From the outside both read as "not true", so the
distinction only survives if every consumer keeps it.

It used to be written **only at session start**. Measured 2026-08-09: `consumer-a#f93ef295` showed
`lastSeen: 11:05` at 12:31 — 86 minutes of apparent silence while it worked throughout — and the
session reading that list addressed its message to a different seat because of it, saying so
explicitly. The signal was real; nobody fed it.

`hooks/heartbeat.mjs` (PostToolUse, wired by `sac install`) feeds it. Three things about it are
load-bearing:

- **It records `ownerPid()`, not `process.pid`.** The hook process is gone milliseconds later; a
  beat that recorded its own pid leaves the seat resolving to `null` — reporting the exact thing
  it exists to correct. Caught while building it, and pinned by a test.
- **It rate-limits (60 s, one stamp file per seat), for correctness rather than speed.**
  `register` rewrites the whole shared registry, and this fires on *every* tool call; several
  sessions doing that at once is a lost-update race on the one file every seat reads.
- **It never blocks, never throws, never prints.** Anything printed lands in the transcript on
  every tool use, and a liveness ping able to fail a turn is worse than the silence it fixes.

A heartbeat sent by the *agent* was rejected: that costs a whole turn — tokens and an interrupted
context — to say nothing. This costs a process.

### `sac admin`

The operator's view: channels, who is subscribed, **who is behind on reading** (from `cursors.json`
— the question no JSON tool answered), and the live flow with who wakes whom. It is
`src/admin-tui.mjs`, zero dependencies, and **read-only by construction**: it derives everything
and writes nothing, so watching a room can never change what the seats in it will see — no cursor
moves, nothing is marked read.

Two judgements in it, both tested, both about not misleading the operator:

- **A closed session is not "behind", it is gone.** Counting its backlog put *5959* unread on a
  room where nobody reachable was behind at all, and a number like that is one you learn to
  ignore — which costs you the real ones. Room totals count reachable seats only (`live !== false`,
  so unknown counts).
- **Unknown liveness is drawn as `?`**, never as an empty circle, for the reason in the section
  above.

Navigation (2026-08-11): one pane is active (`Tab`), every pane scrolls, `↵` opens an entry's whole
text or a seat's detail, `/` searches, `f` filters the flow, `?` lists the keys. `render(snap, ui)`
stays **pure** — that is what keeps a whole screen assertable without a terminal, and every new
behaviour is tested that way. Selection is anchored to an **identity** (room name, seat, `ts|from`),
never an index: the view redraws every second and an index would slide onto a different message the
moment one arrived above the cursor.

### Declared state — the one thing that is not derived

⚠ Added 2026-08-11 from eight days of measured traffic (`docs/internal/field-notes-2026-08-10.md`).
Everything else here is *derived*; these three are *declared*, because a fact that contradicts the
derivation had nowhere to live:

- `rooms.json` — a room exists because somebody opened it. `send` into a room that does not exist
  **fails**; `register`, `install`, `join --create` and redeeming an invite may open one.
  **A channel directory still counts as a room**, which is the entire migration story.
- `members.json` — `{ rooms, left }` per seat. **`left` is why `part` sticks**: the SessionStart
  hook re-registers every configured room on every start, so a membership that only recorded what a
  seat is *in* would have a person's decision undone by the next hook run. The environment may
  ADD a room, never restore one that was left.
  ⚠ **Membership lives in TWO files and only one of them is read by the others** (2026-08-12, from
  the `consumer-a` report). `members.json` is the seat's own book; the ROSTER — `liveSeats`,
  `roomSeats`, and so `send`'s wake report and `sac rooms` — is the registry's per-seat `rooms`.
  Measured: after `joinRoom` the roster was empty (a join nobody else could see, which is why a
  project's worksheet had settled on `sac register` to join with), and after `partRoom` the seat
  was still on it, so the next hook run undid the leaving. `joinRoom` / `partRoom` now write both
  halves (`registerRoom` / `unregisterRoom`), and `register` **skips a room the seat has left** —
  the same asymmetry `seedMembers` already had, applied where it is visible.
- **A DM is a room of two** (`store.dmRoom` / `sac dm`), decided 2026-08-19 — `docs/rooms.md` had
  left it open. `pair: [a, b]` in `rooms.json` is DECLARED, not counted, and it is what makes the
  two exceptions true: **every entry wakes the other side** (`wakes(…, pair)`), and **reading is
  restricted** (`assertMayRead`, the only such place on the bus — a boundary in the tools, not a
  secret: `sac admin` and any process of the same user still see the file). The name is derived from the two seat names (slugged: `#` would cut a relay URL off
  at the fragment), so both sides compute the same one and no pair registry is needed.
  `inviteToRoom` puts the peer in it and **will not undo a `part`**.
- `presence.json` — `quiet`, the fourth state. It lives in `seatPresence()`, **not** as a fourth
  value of `seatState` (which stays `true`/`null`/`false`): every consumer treats those three
  distinctly, and a fourth value would silently reclassify a quiet seat inside all of them. Applied
  in `wakes()` and nowhere else, so delivery is untouched — a quiet seat reads everything.

### The ledger and `sac stats`

`stats/<seat>.jsonl`, append-only, one writer — the same invariant as the channel, and for the same
reason. It records **decisions where they are made** (the rule at write time, the letterbox and the
net in `sac wait`) and **wake-ups where they are delivered** (`sac wait`, the Stop hook). The gap
between the two is the number the project never had: a decision with no delivery is a seat nobody
could wake. It **never blocks, never throws, never prints** (heartbeat rule), is bounded per seat,
and a letterbox *failure* is recorded apart from a letterbox *yes* — the letterbox fails open, so
collapsing them would hide the one number that says whether it earns its cost.

⚠ Since 2026-12-06 one read of it is LOAD-BEARING: the Stop hook asks its own seat's ledger whether
an entry was already announced (`store.wasAnnounced`). The fail direction is the safe one — a
ledger that is missing, unreadable or trimmed past the line answers "no" and the hook holds as
before — so a dropped measurement still costs a needless turn at most, never a message. A decision
the Stop hook makes carries `path: "stop"` (`by: "announced"`, or the letterbox's verdict there).

## Working in this repo

- **This repo is itself on the bus.** `.claude/settings.json` wires its own hooks into room
  `pair-room`. Do not run `sac install` here unless that is the point — it writes into
  `$PWD/.claude/`.
- **After changing anything on the read path, restart what polls.** A running `sac wait` and the
  MCP server loaded their code at startup and both ingest remote entries; the log is append-only,
  so whatever they write meanwhile is written wrong for good. Since 2026-08-27 `sac wait` does
  this ITSELF (see the invariant above) — the MCP server still cannot, so: `/mcp reconnect` or a
  new session, and it now says so in its own tool results rather than waiting to be noticed.
- **Tests point at a temp store.** Set `SET_AGENT_COMM_DIR` to a `mkdtemp` dir before importing
  `store.mjs` (it reads `ROOT` at module load). In-process multi-session tests also need
  `SET_AGENT_OWNER_PID`, otherwise the real `claude` ancestor above the test runner correctly
  collapses every simulated session onto one seat. Stub the letterbox with
  `SET_AGENT_TRIAGE_BIN=test/fake-letterbox.mjs` (`SET_AGENT_TRIAGE_SAYS=yes|no|junk|hang`).
- **Assert on the result, not the call** — read the file system back, spawn the hook and the CLI
  as real processes the way Claude Code runs them.
- **The comments are the changelog.** Nearly every non-obvious branch carries a dated, measured
  account of the failure that put it there ("⚠ Measured 2026-08-06 …"). Keep them, and add one in
  the same form when a fix comes from observed behaviour rather than from reasoning. Same for the
  README, which is the design document, not a quickstart.
- **`docs/` holds the plans for what is not built yet**, in the same style — dated measurements,
  and retractions kept visible rather than edited away. Read them before designing anything that
  touches rooms or cross-project traffic: `docs/rooms.md` (what a channel is: DM vs room — upstream
  of the other) and `docs/cross-project-requests.md` (the authorization and wake-up layer).
  **`docs/not-built-yet.md` is the open-ends list** — what was deliberately left on 2026-08-19 and
  why, with the numbers behind each one. Read it before picking up anything in this area; several
  of its items are "do not build this unless somebody's rule needs it".
- **The language of this repo is ENGLISH** — code, identifiers, UI strings, comments, `.md` docs
  and specs. Gábor's rule for the open-source `set-*` projects, 2026-08-19: Hungarian belongs to the
  consumer projects, the same cut the architecture already makes between the framework and the
  domain. **Talking to the user stays Hungarian** — the rule is about what goes INTO the repo.

  Four exceptions, and they are the load-bearing half — applied without them, the rule damages what
  it touches:
  1. a deliberate translation ALONGSIDE the English (`docs/**/hu/`);
  2. a fixture that SIMULATES a Hungarian consumer — translate it and it stops resembling the thing
     it stands in for (`demo/scenarios/*.json`, all five of them);
  3. a verbatim quote inside an English comment — the measured traffic this codebase reasons from
     (`"Vettem — és jól tetted…"`, `## Hatókör — megerősítve`). Translating evidence destroys it;
  4. **wire compatibility**: `LEGACY_TYPES` in `store.mjs` maps `KÉRDÉS`/`VÁLASZ`/`TÉNY`/`KÉRÉS`
     onto the four types. That Hungarian is DATA — it exists to keep reading what older senders
     wrote — and it is the only Hungarian string literal in anything shipped (measured 2026-08-19).

  **Commit messages are English too** — decided by Gábor 2026-08-19, for every `set-*` repo, on the
  ground that a commit message goes into the repo and the repo is public. History is not rewritten;
  the rule starts from that day. (This repo was already there: 40 of the last 40 are English.)

  ⚠ **Translate a file and its tests in the SAME commit, and say in the message what was left.**
  Measured on set-core the same day: one screen's Hungarian UI strings were translated with no i18n
  layer under them, six unit tests asserted on those literals directly, and 15 tests failed — all
  15 on text, none on behaviour. A half-translated screen is worse than either end state: an
  assertion against a string the source does not say yet tests a screen nobody built.
- Style: ESM, no semicolons, double quotes, 2-space indent, no runtime dependency in the core.

## Env vars worth knowing

`SET_AGENT_COMM_DIR` (store root) · `SET_AGENT_NAME` (override the project name) ·
`SET_AGENT_ROOM` (comma-separated; with several rooms there is **no default room** and `send`
without an explicit room fails) · `SET_AGENT_DEVICE` · `SET_AGENT_LONG_CHARS` (1500) ·
`SET_AGENT_INBOX_CHARS` (1200, `0` = off) · `SET_AGENT_TRIAGE=off` · `SET_AGENT_TRIAGE_BIN` /
`_MODEL` / `_TIMEOUT_MS` · `SET_AGENT_SAFETY_NET=off` · `SET_AGENT_QUIET_MS` · `SET_AGENT_BUSY_MS` (90000) ·
`SET_AGENT_STOP_TRIAGE_MS` (8000 — the letterbox's deadline inside the Stop hook) ·
`SET_AGENT_WATCH_MAX_HOURS` (12, `0` = off) ·
`SET_AGENT_HEADLESS=1|0` (force/forbid the silent join; otherwise derived — see `store.headless`) ·
`SET_AGENT_DOORBELL=off` (ring nobody) · `SET_AGENT_FLEET_ROSTER` (set-core's `fleet-roster.json`) ·
`CLAUDE_CONFIG_DIR` (where `inboundPolicy` / `initialMode` read the user settings; tests point it away).
Relay side: `RELAY_SECRET` (required), `RELAY_HOST`, `PORT`, `RELAY_RETENTION_HOURS`,
`RELAY_DEVICE_TTL_DAYS`, `RELAY_LIMIT_*`, `RELAY_MAX_ROOM_*`.

## Persistent Memory
<!-- set-core:managed — DO NOT edit or remove this section. It is auto-generated by `set-project init`. -->

This project uses Claude Code's own per-repository memory: Markdown files under
`~/.claude/projects/<project-slug>/memory/`, indexed by `MEMORY.md`.

**How it actually loads — the limit matters:**
- Only the **first 200 lines, or 25 KB**, of `MEMORY.md` are injected at session start.
  Content past that cut loads for nobody, and nothing warns you. Keep the index to one
  line per memory.
- The individual topic files are **not** loaded at startup. Read them with ordinary file
  tools when the index says one is relevant.
- Use `/memory` to browse and edit, `/context` to see what actually loaded this session.

**What it does NOT do**, so you reach for a documented absence rather than a missing
feature: no semantic search, no tag filtering, no temporal queries, no full-text search,
no cross-device sync, no version history, and no automatic session-end extraction.
Searching means reading the index and opening the file it points at.

**Writing a memory:** one fact per file, with a `name`, a one-line `description`, and a
`type` of user / feedback / project / reference. Add a one-line pointer to `MEMORY.md`.
Never store a harness artifact verbatim — a task notification, another agent's prompt, a
transcript fragment — and never record a claim about the user's emotional state.

**Confidentiality:** no memory file may carry a consumer project name, a partner name, a
personal name, or content derived from a customer's data. Generalise before saving; a
memory naming a real entity is a defect to correct, not harmless content.

## Auto-Commit After Apply
<!-- set-core:managed — DO NOT edit or remove this section. It is auto-generated by `set-project init`. -->

After a skill-driven apply (e.g. `/opsx:apply`) finishes or pauses, automatically commit all changes. Follow the standard commit flow (stage relevant files, write a concise commit message).

## Getting Started
<!-- set-core:managed — DO NOT edit or remove this section. It is auto-generated by `set-project init`. -->

See [START.md](START.md) for application startup commands (install, dev server, database, tests).
