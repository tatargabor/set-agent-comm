# Can the built-in messaging replace this bus? A feasibility study

**Written 2026-12-06**, on the request "compare the functions, tell us whether we can replace
`sac` with Claude Code's own messaging (`SendMessage` / `ListAgents`), what we gain and what we
lose." It continues `docs/native-messaging.md` (2026-10-19, Claude Code 2.1.303) with the same
method, seven weeks later (2.1.337).

**Verdict: no full replacement — and the reason is no longer the transport.** The built-in tool
is a good transport and the bus already borrows it. What it still does not have is a record, a
project-level address, an attention economy and a path to another account. Those four are what
the traffic on this machine actually depends on. The most useful finding is not a feature gap at
all: **the one-line setting that would let the built-in tool reach most of our sessions has never
been set** (see *Blocker 1*).

## Method, and how far to trust it

- Every Claude Code transcript modified since 2026-11-06 (10,571 files, subagent transcripts
  excluded), counting real `tool_use` blocks, not mentions: `SendMessage`; `mcp__agent-comm__send`;
  Bash calls of `sac send` / `sac dm`; Bash calls of `set-fleet-ask` (which rides the bus).
  Script: a throwaway, not committed; rerun it before quoting a number.
- The bus's own ledger `stats/<seat>.jsonl` and the doorbell records, same window.
- ⚠ **One machine, one owner, traffic produced by our own skills** — the caveat of
  `docs/internal/strategy-2026-08.md` §1.2 applies unchanged. Read the numbers as "what happened
  here", not as a market share.
- ⚠ The built-in count includes sends to teammates and background subagents, not only to other
  sessions, so it **overstates** the built-in's cross-session use. I did not split them.

## What was measured, 2026-11-06 → 2026-12-06

| | built-in `SendMessage` | this bus |
|---|---|---|
| sends (30 days) | **1,795** | **8,199** = 6,415 `sac send`/`dm` + 169 MCP `send` + 1,615 `set-fleet-ask` |
| sends, 2026-10-09 → 10-19 (previous study) | 638 in 10 days | 115 in 10 days |
| failed | 24 (1.3%): mostly a dead `uds:` socket | 526 flagged, but **~210 are a model typing the CLI wrong** (`usage: sac send …`, `'--to' is a flag, not a room name`); ~15 are the honest "wakes NOBODY" |
| held / expired (silent loss) | 5 `peer_message_hold` mentions in all transcripts | n/a — an entry is on disk whether or not anyone is woken |

**The October result has reversed.** Then the built-in tool carried 5.5× the bus's traffic; now
the bus carries 4.6× the built-in's (3.7× without `set-fleet-ask`). I did not measure why. The
likely cause is the desk model — `set-fleet-ask` addresses a *project's desk*, which the built-in
has no concept of — plus the relation rooms (`dm-<a>--<b>`) added since. Treat that as a
hypothesis.

The bus's own cost, same window (`stats/*.jsonl`): 37,220 wake decisions, **3,277 actual wakes**
(2,161 announced by the inbox watch, 1,116 caught by the Stop hook), 4,942 `net:false`.

## Feature by feature

| capability | built-in 2.1.337 | this bus | what replacing it would mean |
|---|---|---|---|
| deliver to a live session | yes, ~2 s, between tool calls | yes, via the doorbell (the same socket) or the watch | **equal** — we already call their socket |
| list peers + live/idle/busy/shell | `ListAgents`, free, harness-true | registry + 3-state liveness + heartbeat hook | **built-in wins**; our heartbeat could go |
| address | `<project>-<2 hex>`, dies with the window | project, seat, alias, Fleet label, desk | we lose project-level and stable addressing |
| record / history / cursor / unread | none: "you don't check an inbox" | `channels/<room>/<seat>.md`, `inbox`, `history`, `unread` | we lose the audit trail and every restart-proof answer |
| a closed window's mail | gone | stays, the successor reads it | lost |
| delivery ≠ interruption | none: every message is a turn | `isForMe` vs `wakes`, `quiet`, busy-hold, letterbox | lost: this is the 37,220 → 3,277 reduction |
| rooms, DMs, relation rooms | none | 303 channel dirs, 242 of them DMs/relation rooms | lost |
| declared scope (`focus`) | none | `focus`, read by the watch and by peers | lost |
| another machine, same account | yes, Remote Control | relay | **built-in wins** (if sessions run there) |
| another account | **no** | encrypted relay, rooms keyed per partner | lost; no substitute exists |
| receipts / "was it read" | "sent" only; a held message looks sent | cursor + `re:` | lost |
| permission model | a prose rule + a mode-parity hold | `policy.mjs` (built, not wired) | neither is enforced in code |
| install cost | none | hooks, a launcher, a watch or doorbell | **built-in wins** |
| standing cost | none | one process per session on a watch (~38–100 MB), 12 h cap | **built-in wins** |
| consumers that read our files | — | `set-core` Fleet reads `sac owner`; the watchdog reads the ledger; the desk tooling reads entries; the email desk takes preview+hash requests | each must be rebuilt on something else |

## Blockers, in the order they decide the answer

### 1. Most of our sessions would hold the built-in's messages

Of 2,134 seat records, **1,366 (64%) run `bypassPermissions`**, 717 `auto`, 49 `acceptEdits`, 2
`default`. A bypass-mode receiver **holds** a peer message unless
`crossSessionInbound: "accept"` is set (measured 2026-10-19, `native-messaging.md`: *held,
dropped at expiry*; a sender-asserted mode does not release it). `crossSessionInbound` is set
**nowhere** — not in the user settings, not in any project's. That is why the doorbell rang
**15 times in 30 days** while the watch and the Stop hook delivered 3,277 wakes: for two thirds of
the seats the "better" path was never available. The built-in tool, used directly, has the same
gap and worse feedback (it reports "sent").

This is a one-line setting per machine, and it is an **owner decision**, not mine: it lets any
local session start a turn in a bypass-mode window. It is peer authority, not user authority, and
the receiver labels it so — but it is a widening of what can drive an unattended agent.

### 2. No record means no restart

Rooms are not the point; the file is. Every consumer above reads the record after the fact. The
built-in tool's own description says messages *"enqueue and drain at the receiver's next tool
round"* and that the receiver *"does not check an inbox"*. A `/clear`, a crash or a replaced
window loses the thread, and 87% of October's bus traffic was between sibling windows of one
project — exactly the case where windows are replaced most.

### 3. Project and desk addressing

`set-fleet-ask <project>` works because a project has a desk that is found or started. The
built-in names a session, and the name changes when the window does (October: 5 failures
*"No agent named … is reachable"*, 1 duplicate name). A replacement needs an address book
anyway — which is `aliases.json` plus Fleet labels, i.e. what exists.

### 4. Another account

The relay is the only path to a partner outside the owner's account, and it carries the
encrypted rooms. Nothing built-in reaches it.

## Options

| | what | gain | lose | cost |
|---|---|---|---|---|
| **A. Full replacement** | drop `sac`, use `SendMessage` + `ListAgents` | no install, no watch, no registry | blockers 2–4, all four consumers | rebuild a record, an address book and a relay on top of a tool that is designed to have none — the bus again |
| **B. Deepen the hybrid** (recommended) | built-in socket is the **only** wake path; bus is the record, address book, economy and bridge | the standing watch (~38–100 MB × sessions), the watch's restart storms, the 1,116 Stop-hook catches, the heartbeat hook (`ListAgents` knows liveness) | nothing a consumer uses | small: set the one setting, make the doorbell the default, delete code behind it |
| **C. Status quo** | as today | none | keeps paying for a doorbell that rings 15 times a month | none |

## Recommendation: B, in this order

1. **Decide `crossSessionInbound: "accept"`** for this machine's user settings (owner's call;
   see blocker 1). Without it nothing below moves.
2. **Re-measure the doorbell** a week later: rings per month versus watch announcements. The
   claim "most seats can be rung" is currently a prediction from the mode table, not a result.
3. **Where a seat is ringable, stop asking it to arm a watch** — already done in the
   SessionStart note; the gap is that 64% were never ringable, so the old path stayed.
4. **Retire the heartbeat hook only after** `ListAgents` is shown to cover what `seatState`
   answers for a *closed* seat (it lists live sessions only; the registry also answers "gone").
   Do not collapse `true / null / false` into the built-in's states: `null` ("unknown") has no
   equivalent there.
5. **Keep, and say so in the README:** the channel files, `wakes()` and the economy, aliases and
   project/desk addressing, the relay, `owner`. These are the product; the transport was never.

## What would change this verdict

- The built-in gains **persistent mail** (a log or a drained-later inbox) *and* a project-level
  address — then A becomes a migration instead of a rebuild.
- `crossSessionInbound` is set and the doorbell still rings under 100 times a month — then the
  watch/Stop-hook machinery is carrying the load for a reason I have not found.
- The partner on another account moves onto the owner's account or an organisation.

## Not measured

- Why the bus overtook the built-in since October (hypothesis above).
- The split of built-in sends between sessions and subagents.
- Whether the ~210 CLI-syntax errors are a skill problem (the `agent-comm` skill's wording) or a
  CLI problem (`sac send <room> <type>` positional order). They are 40% of all "bus failures" and
  cost a turn each; worth its own look regardless of this study.
  ⚠ **Measured the same evening, and two of those three claims are retracted — see below.**

## Addendum 2026-12-06 (evening): the "~210 CLI-syntax errors", measured

Same window and transcripts, every Bash call of `sac send` whose result carries the usage line or
the *"is a flag, not a room name"* text: **360** of 6,403 calls. Classified by the shape of the command (samples of each group read):

| what the call was | count | a failure? |
|---|---|---|
| `sac send --help` (184 alone, 18 with arguments before it) | **202** | **no** — exit 0, it asked for the usage |
| a flag before the positionals: `send --to <seat> FACT "…"` | 73 | yes |
| the type left out: `send <room> "…"` | 39 | yes |
| the room left out with no `--to`: `send FACT "…"` (5 of them with `--re <ts>`) | 21 | yes |
| a flag that does not exist (`--room`, `--type`, `--kind`, `--message`, `--text`) | ~8 | yes |
| a bare `send`, to read the usage | 7 | no, in intent |
| not explained by the command text, or not a send at all | ~10 | — |

**Retracted: "~210 errors".** A second pass that leaves the help calls out finds **149 failed
sends of 5,712 (2.6%)**. The first script flagged a help call as a failure because the usage line
itself says *"wakes nobody"* (the `--quiet` text, in the usage since 2026-11-28) and the script
matched `/wakes NOBODY/i`. So the table's "526 flagged" is inflated by about 200 as well, and its
"~15 honest wakes NOBODY" was not re-counted and should not be quoted.

**Retracted: "cost a turn each".** After each of the 149, the next send in the same transcript
was a success 135 times, failed again 12 times, went through the MCP tool or `set-fleet-ask`
twice, and was missing **0** times; the gap was a 4 s median (7 s at the 90th percentile, 60
measured). A failed send costs one more tool call inside the same turn, and none was found that
ended in an unsent message. ⚠ "The next send" is inferred to be the retry, not shown to carry the
same text.

**The question it was asked for — skill or CLI — is answered "both":**

- *CLI:* the largest group is an order the parser could take. `takeFlag` already lifts `--to` and
  `--re` out from anywhere; only the `ROOM_FIRST` guard (a flag is never a room name) refuses
  them in front. 62 of the 73 came from one consumer project, whose sessions settled on that form.
- *Skill:* the CLI carries 6,415 sends against the MCP tool's 169, and the `agent-comm` skill
  names the CLI form of `send` exactly once — as `sac send --quiet`, a flag-first form the CLI
  refuses. The 202 help calls are sessions looking the syntax up, and they are rising: 22–32 a
  day since 12-03 against 1–11 a day in November. Why they rose was not measured.

**And one measurement on recommendation 1.** `crossSessionInbound: "accept"` was set in the user
settings at 17:10 that day (owner's decision). Within five minutes three newly started seats had
recorded `inbound: accept` and one of them was rung. At 17:22, of 12 live seats, 2 were ringable,
9 were still `bypass-mode` (windows started before the setting keep holding until they restart)
and 1 was stale; 18 `sac wait` processes held 1,644 MB. One of the two ringable seats was still
asked to arm a watch, correctly: it is in a relay room, and the watch is what pulls those.
