# Codex app-server bridge probe v2: direct function mode

Date 2026-11-26. `codex-cli 0.172.0` (`codex app-server --strict-config`), ChatGPT Plus account already logged in (default
`CODEX_HOME`). Probe: `poc/bridge-codex-v2.mjs`. Model `gpt-6-luna`, effort `low`. Direct function mode = process flags
`BASE_FLAGS` of `bridge-codex.mjs` plus `-c model_catalog_json=<codex debug models, gpt-6-luna tool_mode and
multi_agent_version set to null>` (regenerated today; same JSON as the earlier `debug-models.json`).
Logs: `$V2` = `/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/bridge-probe-v2/codex/`,
one `run-<time>/` per invocation (`events.jsonl`, `timeline.txt`, `report.json`). Times below are ms after the
`turn/start` request unless stated.

**Cost:** 15 turns reached the model, 27 samplings (27 `turn/moderationMetadata`, one per sampling). One more turn
(empty input, run `16-48-43`) was aborted by `thread/delete` 3 ms after `turn/started` with no sampling event; whether a
request left the machine is unknown. `account/rateLimits/read`: 5-hour 0% before and after, weekly 89% before and after.
**Safety:** every process had a new empty cwd under `$V2/run-*/cwd-*`, `sandbox:read-only`, `approvalPolicy:untrusted`;
approvals, `requestUserInput` and elicitations would have been declined. All 14 server requests were `item/tool/call` for
the fake `dsh.slow_echo` / `dsh.clock_now`. No token or credential file was read; logs mask e-mail addresses.
**Cleanup:** all 7 persistent threads were deleted (`thread/deleted` ×7; `thread/list {includedThreadIds}` → 0, also with
`archived:true`); `find ~/.codex/sessions ~/.codex/archived_sessions -newermt "2026-11-26 16:48"` lists no file.
Ephemeral threads were never written [I]. Not inspected: codex's own `logs_2.sqlite` / `state_5.sqlite`, which may keep
log or metadata rows of these sessions.

Labels: **[O]** observed live in this probe · **[R]** read (generated TS bindings in
`scratchpad/bridge-probe/codex/ts-exp/v2/`, binary strings, DSH source) · **[I]** inferred.

## Capability table

| # | Question | Answer | |
|---|---|---|---|
| A1 | Signal "this sampling is over, nothing more until a tool is answered" | **`rawResponse/completed`** (experimental raw events). In 9/9 tool samplings it came after the `item/tool/call` (0.5–26 ms later) and before any answer; nothing else arrived until the answer | O |
| A2 | Same with stable notifications only | **None.** Between `item/tool/call` and the answer only `turn/moderationMetadata` arrives; it is per sampling but not ordered after the calls | O |
| A3 | Full set of calls of one sampling | The raw `function_call` items (turnId, call_id) since the previous `rawResponse/completed`. Each produced its `item/tool/call` before `rawResponse/completed`. Never more than one call per sampling | O; >1 call unverified |
| A4 | Two calls in one sampling | **Not producible.** 3 prompts, 6 tool samplings, always one call per sampling. `supports_parallel_tool_calls:true` in the catalog is dropped on load | O |
| A5 | Where raw events exist | Only on a thread created by `thread/start {experimentalRawEvents:true}` and still loaded. Kept after a completed turn and after `thread/revert`; **lost after `thread/resume`** (new process or same process after unload). Resume/fork have no such field | O, R |
| B1 | Usage before the answer | `rawResponse/completed.usage` (exact, per sampling). `thread/tokenUsage/updated` with the same numbers comes only after the answer | O |
| B2 | Double counting | `tokenUsage.last` repeats the raw usage 17/17 times; `thread/resume` replays the previous turn's usage once more | O |
| C1 | `turn/start.toolOutput` ("only the outputs") | Accepted with `input:[]`; adds a `function_call_output` **without `call_id`** (ThreadItem `functionCallOutput`); not paired with the dangling call | O |
| C2 | Continue without user input | **Yes:** inject `…, function_call, function_call_output`, then `turn/start {input:[]}`. Accepted, adds no item, the model continued from the output | O |
| C3 | Injected history persistent across restart; dynamicTools after resume | Yes and yes: new process + `thread/resume` recalled every injected fact; `dsh.clock_now` called as a direct function (`call_…` id) | O |
| C4 | `thread/revert` on that thread | Works in direct mode across the injected prefix; model view rolled back; next sampling uncached | O |
| D1 | Idle app-server | 66 MB RSS (25 MB anon), 0 CPU ticks and 0 notifications in 60 s, no child process | O |
| D2 | RSS with 1 / 5 / 20 idle threads | 90 / 104 / 148 MB (≈3 MB per thread) with the bridge flags; the reviewer's 11–15 MB came from features the bridge turns off | O |
| D3 | Which call unloads | `thread/unsubscribe` **only with `thread_unload_delay_secs`** (process `-c` or per-thread `thread/start.config`); `thread/archive`, `thread/delete` | O |
| D4 | Memory after unload | Not returned, but reused: three waves of 20 threads end at 160 MB | O |
| E1 | Next turn's view of an interrupted call | `function_call_output "dynamic tool call was cancelled before receiving a response"` + a **user** message `<turn_aborted>…` | O |
| E2 | Stale answer | Silently dropped (no reply, no error, no `serverRequest/resolved`), also while a new call is pending. Ids rise per process and restart at 0 in each new process | O |
| E3 | Interrupt race | `turn/interrupt` sent before `turn/started` → `-32600 "no active turn to interrupt"`; the turn ran to completion | O |

## A. End-of-sampling signal

**(i) One call, raw events on** (run `16-51-57`, A1) [O]:
```
+2950.2 ntf rawResponseItem/completed function_call dsh.slow_echo call_id=call_35f2… args={"text":"a1"}
+2950.7 ntf item/started dynamicToolCall id=call_35f2… status=inProgress
+2950.9 sreq item/tool/call #0 callId=call_35f2…
+2955.0 ntf turn/moderationMetadata {metadata:{prompt:{omnimod:…}, generation:{}, tool_call:{}, tool_response:{}}}
+2956.9 ntf rawResponse/completed responseId=resp_0509… usage={inputTokens:1448,cachedInputTokens:0,outputTokens:20,totalTokens:1468}
          (nothing for 6.0 s)
+8957.8 sres result #0 "echo: a1"
+8960.3 ntf item/completed dynamicToolCall status=completed · +8960.9 rawResponseItem/completed function_call_output
+8961.3 ntf thread/tokenUsage/updated last={…same 1448/0/20/1468…} · +8961.4 account/rateLimits/updated
+9889.9 item/started agentMessage phase=final_answer … +9973.1 rawResponse/completed … +9975.4 turn/completed
```
**(iii) Text, then a call, one sampling** (run `16-52-25`, A3) [O]: `+2193.0 item/started agentMessage phase=commentary`
→ deltas "Checking now." → `+2556.6 item/completed agentMessage` → `+2557.2 raw message assistant phase=commentary` →
`+2689.4 raw function_call` → `+2689.9 item/started dynamicToolCall` → `+2690.0 sreq item/tool/call #0` →
`+2692.9 moderationMetadata` → `+2693.3 rawResponse/completed {in:1472, out:30}` → answer at `+8691.3`. The text item
is complete before the call, so text blocks can be closed before `tool-call` blocks in the same DSH stream.
**(ii) Two calls** [O]: "Issue two dsh.slow_echo function calls in this same response, as parallel tool calls …" with
the plain catalog (A2b) and with `supports_parallel_tool_calls:true` (A2), and "These two calls are independent, so emit
both function calls together … dsh.clock_now, and dsh.slow_echo" (A2c, run `16-54-04`). Every time: call 1 →
`rawResponse/completed` → (6 s hold) → answer → new sampling → call 2 → `rawResponse/completed`. Three samplings per
turn. `codex debug models -c model_catalog_json=<parallel copy>` renders gpt-6-luna without the key (tool_mode and
multi_agent_version also absent, so the file was read) [O]: the 0.172.0 catalog schema does not have it. The only
`supports_parallel_tool_calls` in the binary sits among MCP server keys (`startup_timeout_sec … supports_parallel_tool_calls
tool_input_schema_max_bytes`) [R]. `DynamicToolFunctionSpec` is `{name, description, inputSchema, deferLoading?}` [R].
Whether the outgoing request carries `parallel_tool_calls` was not observable.
**Raw events off** (run `16-52-25`, A4) [O]: `+2381.0 item/started dynamicToolCall` → `+2381.3 sreq item/tool/call #0`
→ `+2387.1 turn/moderationMetadata` → nothing until our answer at `+8382.1` → `item/completed` → `tokenUsage/updated`.

**Gaps over the 9 tool samplings** (A1, A3, A2b×2, A2×2, A2c×2, E1r) [O]: `item/tool/call` → `rawResponse/completed`
0.5, 3.3, 6.0, 6.0, 9.4, 13.1, 19.0, 21.3, 26.0 ms. `turn/moderationMetadata` → `rawResponse/completed` 0.4–7.7 ms in all
17 raw samplings, but in A2's second sampling it came 0.5 ms **before** the `item/tool/call`, and in final-answer
samplings before `item/completed agentMessage`.
**Schema** [R]: `RawResponseCompletedNotification {threadId, turnId, responseId, usage, usageMetadata}`, doc "Internal-only
notification containing the exact usage from one upstream Responses API completion". `ThreadStartParams.experimentalRawEvents`:
"opt into emitting raw Responses API items … for internal use only (e.g. Codex Cloud)"; it is in no other params type.

**Rule for the bridge (raw events on):** collect raw `function_call` items per turnId; on `rawResponse/completed`, if the
set is non-empty, emit usage and `finish {tool-calls}` with exactly that set, then clear it. Match each call to its
`item/tool/call` by `callId`. If a request has not arrived yet (possible only if codex dispatches several calls one after
another; never seen), keep DSH's result until it arrives. A `rawResponse/completed` with no calls is the final sampling
(`turn/completed` followed within 0.8–22 ms in 8/8 final samplings [O]).
**Failure modes [I]:** both fields are experimental and labelled internal; any resume removes the signal (A5), so the
bridge must not run tool turns on a resumed thread (see C). Codex-internal retries of a sampling (`error willRetry`) were
not observed; whether a failed attempt emits raw items is unknown.
**Least-bad rule without raw events [I]:** end the DSH stream at the first `item/tool/call`, after a quiet window of
about 50 ms in which further `item/tool/call` of the same turn join the step (observed call → end of sampling ≤ 26 ms).
Failure mode: a later call of the same sampling that arrives after the window becomes an extra DSH step with no usage,
and DSH's history then splits one native message into two. `moderationMetadata` cannot replace the window: it can precede a
call.

## B. Usage

- Only `rawResponse/completed.usage` is available before the answer [O]. Example A1: `{inputTokens:1448,
  cachedInputTokens:0, cacheWriteInputTokens:0, outputTokens:20, reasoningOutputTokens:0, totalTokens:1468}`.
- Mapping to DSH `TokenUsage` (counts are disjoint: `inputTokens` is uncached input only,
  `packages/llm/llm/src/types.ts:177-196` [R]): `inputTokens = inputTokens − cachedInputTokens`, `cacheReadTokens =
  cachedInputTokens`, `cacheWriteTokens = cacheWriteInputTokens`, `outputTokens`, `reasoningTokens =
  reasoningOutputTokens`, `totalTokens`. Whether DSH's `outputTokens` should exclude reasoning was not checked
  (reasoning was 0 in every sampling).
- One DSH stream = one sampling, so each stream carries its own usage and nothing is counted twice, provided the bridge
  ignores `thread/tokenUsage/updated`: its `last` equalled the raw usage 17/17 times [O], and after `thread/resume` it is
  emitted once more with the **previous** turn's id and unchanged `total` (run `16-56-35`: resume at 13046 ms, replay at
  13085 ms, `turnId …d08463`, `total 1468`) [O]. `total` is not monotonic: after `thread/revert` it fell from 12215 to
  8333 (run `16-55-15`) [O].
- DSH keeps only the last `usage` chunk of a stream (`assembler.ts:85-86`; installed `dsh-llm/lib/index.js:1044-1045`,
  same) [R]. If a stream ever spans two samplings (a steer that makes codex sample again), sum them into one chunk [I].
- Without raw events nothing truthful exists for stream n: report no usage in stream n and only sampling n+1's usage
  in stream n+1 (summing n into n+1 would double the context baseline DSH's token meter takes from the last call) and
  keep sampling n in the bridge's own ledger [I].

## C. C-resume and repair on a persistent thread (run `16-55-15`, process PD1 then PD2)

- `thread/inject_items` on a thread with raw events echoes every model-visible item as `rawResponseItem/completed`,
  injected ones tagged `turn_id:"auto-compact-N"`; on the first inject the echo includes `additional_tools` and the
  developer messages [O]. A zero-cost way to check what the model will see.
- **C1, toolOutput:** inject `[user "Remember: my code word is ZEBRA-42. Now call dsh.slow_echo with text 'kiwi' …",
  function_call call_seed_kiwi_1]`, then `turn/start {input:[], toolOutput:{name:"slow_echo", namespace:"dsh",
  output:"echo: kiwi MANGO-7", retain:true}}`. Echo: `function_call_output {name:"slow_echo", namespace:"dsh",
  output:"echo: kiwi MANGO-7"}` with **no `call_id`**, plus `item/started|completed functionCallOutput`. Answer "echo:
  kiwi MANGO-7 ZEBRA-42", 1 sampling, `cached 0` [O]. The binary has "`toolOutput` cannot be combined with nonempty
  `input`" [R]. It does not answer a specific call, so it is not a repair tool for DSH's call ids [I].
  (A script bug, now fixed, then injected the same output once more for `call_seed_kiwi_1`; it was accepted.)
- **C2, empty input:** inject `[user "Next: call dsh.slow_echo with text 'lime' …", function_call call_seed_lime_2,
  function_call_output "echo: lime PEAR-9"]`, then `turn/start {threadId, input:[]}`. The echo between `turn/started`
  and the reply was **empty** (no user item); `thread/read` shows that turn with only an `agentMessage`. Reply "echo:
  lime PEAR-9", 1 sampling [O]. In the dry run the same empty input was accepted too [O]. "input must not be empty" exists
  in the binary [R] but did not apply to `turn/start`.
- **C3, restart:** PD1 closed; new process PD2 (same flags), `thread/resume {threadId, excludeTurns:true}` (no tool list),
  then "Call dsh.clock_now. Then … my code word and exactly what slow_echo returned for 'kiwi' and for 'lime'". Result:
  `item/tool/call #0 callId=call_91a6… dsh.clock_now`, reply "ZEBRA-42; kiwi: echo: kiwi MANGO-7; lime: echo: lime
  PEAR-9". First sampling `in 1658, cached 1408`: the prompt cache survived the restart [O]. No raw events after this
  resume (0 `rawResponse/completed` in 6 samplings of PD2) [O].
- **Revert:** after E1/E2, `thread/revert {beforeTurnId:<E1>}` → `thread/status notLoaded → idle`, `thread/reverted`, a new
  rollout path `…-<threadId>_<uuid>.jsonl`; `thread/read` keeps the 3 earlier turns. Next turn "list … every text you
  have passed to dsh.slow_echo …" → "kiwi, lime; ZEBRA-42" (no zulu/yankee), `cached 0` of 1767 [O].
- Run `17-00-02` (RV) [O]: the inject echo counted 4 items after `thread/start`, 1 after a completed turn, **1 after
  `thread/revert`**, **0 after unsubscribe + `thread/resume` in the same process**.
- **Repair recipe this supports [I]:** for a cold session or a rewritten DSH prefix, `thread/start` (raw on) + one
  `inject_items` of DSH's history ending in `function_call` + `function_call_output` + `turn/start {input:[]}`. No synthetic
  user text; costs one uncached sampling (C1, C2 and every fresh thread: `cached 0`). Within one loaded thread,
  `thread/revert` to the turn's start + inject + empty turn keeps raw events and the thread id (also uncached).
  Prefer this over `thread/resume`, which keeps the cache but loses the end-of-sampling signal.

## D. Memory and unloading (runs `16-49-27`, `16-57-19`; zero turns)

| Process flags | init | 1 thread | 5 threads | 20 threads |
|---|---|---|---|---|
| bridge flags + direct catalog (the bridge) | 66 MB | 90 | 104 | 148 (anon 90) |
| bridge flags, default catalog (code mode) | 63 | 85 | 95 | 120 |
| reviewer's 3 flags (apps, plugins, … on) | 67 | 146.5 | 201 | 304.5 |

Ephemeral threads with the 2-tool `dynamicTools` [O]. The ~1.2 MB/thread extra of the direct catalog may be a per-thread
copy of the 840 KB catalog [I]. With real turns: one loaded thread after 1–4 short turns, 94–106 MB [O].
- **Idle:** 66.3 MB after init and after 60 s, `cpuTicks` 7 → 7 (0 s CPU), no notification, 23–31 OS threads, no
  child process [O]. Network use not measured.
- **Default `thread/unsubscribe`:** `{status:"unsubscribed"}`, but 30 s later all 20 still listed by `thread/loaded/list`,
  no `thread/closed`, RSS 148 → 130 MB [O]. The default delay was not found.
- **Unloads [O]:** unsubscribe with `-c thread_unload_delay_secs=1|2` (`thread/closed` 2004 ms after unsubscribe at
  delay 2; 20/20 closed per wave at delay 1); unsubscribe on a thread started with `config:{thread_unload_delay_secs:1}`
  in a default process (closed within 5 s); `thread/archive` (`status notLoaded` + `thread/archived`); `thread/delete`
  (`notLoaded` + `thread/deleted`; on an active turn it first aborts the turn). An unloaded persistent thread resumes in
  the same process at no model cost (`thread/resume` → idle, listed again).
- **Waves (delay 1):** 20 loaded 148.8 → all unloaded 148.9; again 157.8 → 154.4; third 20 loaded 159.9 [O]. RSS is not
  given back but is reused; the per-thread state does not accumulate once threads unload.

## E. Interrupt hygiene (runs `16-56-35` with raw events, `16-55-15` without)

```
+2897.1 raw function_call dsh.slow_echo call_id=call_d692… {"text":"zulu"} · +2904.6 sreq item/tool/call #0
+2914.1 rawResponse/completed {in 1448, out 20}
+5907.9 req turn/interrupt
+5918.7 item/completed dynamicToolCall status=failed out=[]
+5923.5 raw function_call_output call_id=call_d692… output="dynamic tool call was cancelled before receiving a response"
+5929.4 thread/tokenUsage/updated · +5932.2 raw message role=user "<turn_aborted>\nThe user interrupted the previous turn on
        purpose. Any running unified exec processes may still be running in the background. If any tools/commands were
        aborted, they may have partially executed.\n</turn_aborted>"
+5938.9 res turn/interrupt {} · +5939.1 turn/completed status=interrupted
```
stderr: `ERROR codex_core::tools::router error=dynamic tool call was cancelled before receiving a response` [O].
- Late answer to `#0` 2 s after `turn/completed`: no response, no error, no notification in the next 3 s [O].
- Next turn (after unload + resume): the model was asked whether the zulu call returned anything → "NO-RESULT. echo:
  yankee". While the new `#1` was pending, the bridge sent `STALE-R1-AGAIN` to `#0`: nothing happened; `#1` got "echo:
  yankee" 1.5 s later and only that reached the model [O]. Same result on PD2 without raw events (`#1` stale, `#2` new) [O].
- **Can a stale id be answered into a later turn?** Not within one process: ids rise per connection (`#0, #1` in PE;
  `#0, #1, #2` in PD2) and a late id is ignored [O]. Every new process starts again at `#0` (PA, PB, PC, PD2, PE) [O], so a
  bridge that keyed pending answers by bare id across a restart could answer a new request with an old result. Key by
  (process generation, id) and check `callId` [I].
- `serverRequest/resolved` was never sent in any run [O]. The bridge clears its pending map on `turn/completed
  interrupted`.
- **Race:** `turn/interrupt` sent 0.2 ms after the `turn/start` response and 0.9 ms before `turn/started` returned
  `{code:-32600, message:"no active turn to interrupt"}`, and the turn completed ("OK") [O]. Interrupt only after
  `turn/started`, or retry.
- After an interrupt the native history holds the cancelled output and `<turn_aborted>`, which DSH's history lacks; the
  bridge either accepts that difference or removes it with `thread/revert` + inject (C) [I].

## What this changes in model-bridge.md

1. Replace the `thread/tokenUsage/updated` marker (3.2 table, 2.3 step 5) with `rawResponse/completed`, and take usage
   from it. Record the second experimental dependency (`experimentalRawEvents`, labelled internal). bridge-codex.md §3
   (line 126) still lists `tokenUsage` before the answer; the order is the reverse.
2. Never `thread/resume` a thread the bridge will run tool turns on: raw events end there. Cold start, restart and prefix
   repair become `thread/start` + `inject_items` + `turn/start {input:[]}` (C2). Persistent threads are then needed
   only for `thread/revert`; check whether ephemeral threads support revert before choosing.
3. Plan for one call per DSH step on ChatGPT (A4), keeping the multi-call path for safety.
4. Set `thread_unload_delay_secs` (or per thread through `thread/start.config`); count about 3 MB per idle thread and
   recycle the process to return RSS.
5. After interrupt: drop pending ids, key them by process generation, and wait for `turn/started` before interrupting.

## Not verified

Two or more calls in one direct-mode sampling; codex-internal retries; reasoning items (none at luna/low); holds over
6 s in this run (420 s held earlier, see the review); per-thread RSS with long histories; whether ephemeral threads
support `thread/revert`; whether the outgoing request sets `parallel_tool_calls`; the default `thread_unload_delay_secs`.
