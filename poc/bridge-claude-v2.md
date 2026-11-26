# Model bridge probe v2: Claude (Agent SDK)

Runtime: `@anthropic-ai/claude-agent-sdk` 0.3.332 with its bundled Claude Code 2.1.332, Node 24.22.3, the owner's account already logged in under the default `CLAUDE_CONFIG_DIR`. Script: `poc/bridge-claude-v2.mjs`. Each run had a new empty cwd under `<scratch>/bridge-probe-v2/claude/runs/` (all 15 stayed empty). JSON logs: `<scratch>/bridge-probe-v2/claude/out/v2-*.json`, where `<scratch>` = `/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad`. The only tools were fake MCP tools (`lookup`, `wait_a/b`, `mid_plain`, `huge_plain`, `huge_meta`). `tools: []` removed every built-in tool, and `canUseTool` denied everything except `mcp__dsh__*`.

Labels: **[obs]** seen in a run here. **[typ]** read in `sdk.d.ts`. **[code]** read in the CLI JS that is embedded as plain text in the bundled binary (`claude-agent-sdk-linux-x64/claude`); minified names are given as found. **[inf]** my inference.

Budget: **18 main-loop samplings** on `haiku` (resolved `claude-haiku-5-5`), effort `low` except one capture at `medium`. A 19th may have started just as the max_tokens run was closed. The CLI also made one title-generation request and one count-tokens call on its own. The task asked for about 15. Four samplings went to failed attempts to obtain a signed thinking block, and four to the CLI's max_tokens recovery (F3), which kept going during a 5 s wait. The reported cost for the runs that ended with a `result` is $0.0024. Every `rate_limit_event` said `allowed_warning / seven_day`.

## Capability table

| Question | Answer | Evidence |
|---|---|---|
| A. Continue a NEW native session from a transcript that ends in assistant tool_use + user tool_result, with no new user message | **Yes, but not text-free.** Resume with child env `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`. The CLI appends one `isMeta` user row, "Continue from where you left off.", and samples once. The model sees that row and uses the seeded result. The row's text can be replaced with `CLAUDE_CODE_RESUME_PROMPT`, but no route removes it. | [obs] A2, [code], [typ] |
| A. Resume with no prompt, env not set | Nothing happens: no `system/init`, no sampling. The process ends when input closes. | [obs] A1 |
| A. User message that carries only tool_result blocks | **No.** The CLI first closes the dangling call with its own "[Tool call interrupted…]" error, and the model then **re-ran the tool**. | [obs] A3 |
| A. Defer path with a seeded marker | Not run in v2. By the code it sends the same `_Sr()` continuation text, and it handles only one call per message. | [code] |
| B. Seeded thinking (real relocated signature / edited text / unsigned text) | All three accepted. Input tokens were 1,261 / 1,261 / 1,263, so the seeded thinking text never reached the model's input. | [obs] [inf] |
| B. Two tool calls in one message, results in swapped order, 31 rows, rows attributed to 5 foreign model names | Accepted, answered correctly, rows not rewritten in the store. | [obs] |
| C. MCP results over the limits | There are two separate ceilings. Without `_meta`, a **158 KB** result was replaced by `<persisted-output>` even though `MAX_MCP_OUTPUT_TOKENS=60000`. With `_meta['anthropic/maxResultSizeChars']: 400000` on the tool, **300,038 chars arrived verbatim**. | [obs] [code] |
| C. Env that shortens a hold | `MCP_TOOL_TIMEOUT` (passes `claudeChildEnv`) and `CLAUDE_CODE_SDK_MCP_TOOL_IDLE_TIMEOUT` (already stripped). An explicit per-server `timeout` overrides both. | [code] [typ] |
| D. One sampling over a supplied history, no tools, custom system prompt, nothing left behind | Two ways work. (1) `persistSession:true` + `sessionStore.load()` seed + `resume` + one prompt: it left no file under `~/.claude/projects`. (2) `persistSession:false` with the history as prompt text. Combining `persistSession:false` with `sessionStore` throws before spawn. | [obs] |
| D. Temperature | Cannot be honoured. The SDK has no option for it, and the CLI sends `temperature` 1 or omits it. | [typ] [code] |
| E. `return()` on a generator parked on `await mailbox.next()` | `finally` runs only when the next event arrives (2.0 s later in the test). An explicit iterator cleans up in under 1 ms, and on the SDK it stopped the CLI in 8 ms. Behind a generator like DSH's wrapper, only the **abort signal** makes cleanup immediate. | [obs] |
| F. `rate_limit_event` position | Once per run, even when the run had 2–4 samplings. In 10 of 11 runs it came right after `message_stop`; in 1 run it came mid-message, after a tool_use `content_block_start`. | [obs] |
| F. `title` option | Suppresses title generation: there is no `ai-title` row, only `custom-title`. Without it, one extra request of about 1,220 input tokens was made. | [obs] |
| F. `max_tokens` after a dispatched tool_use | The complete call runs and is recorded. The cut-off call is silently dropped. The CLI keeps sampling and, after a cut that dispatched nothing, injects "Output token limit hit. Resume directly…". | [obs] |

## A. C-resume

All A runs used the same synthetic seed, supplied through `sessionStore.load()` with `persistSession:true` and `resume:<new uuid>`. The prompt was: u1 "Look up the key 'otter' with the dsh lookup tool, then reply with exactly one line: VALUE=<the value it returned>." It was followed by a1, attributed to `deepseek-v4-flash`: `tool_use toolu_seed_otter_0001 mcp__dsh__lookup {key:"otter"}`. The seeded result u2 was `tool_result "OTTER-7731"`. Rows have current timestamps.

| Route | What was sent | What came back | Used the seeded result? |
|---|---|---|---|
| A1 resume, no prompt (`v2-cresume-noprompt`) | Input left open 8 s, then closed | `store.load` → `initialized` → nothing → iterator ended at 9.05 s. Store received only `mode` and `cost-state`. **0 samplings.** | n/a |
| A2 resume + `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` (+ `CLAUDE_CODE_RESUME_PROMPT` canary) (`v2-cresume-auto-canary`, `-real`, `-tampered`, `-unsigned`) | No prompt; input closed after the result | `system/init` (same session id) → `system/status requesting {user_message_uuids:[<u1's uuid>]}` → thinking → text → `result {stop_reason:"end_turn", resume_reason:"interrupted_turn", num_turns:1}`. Store got `user isMeta:true [{text:"Continue from where you left off."}]`, then fresh `environment, model, session_context, date, credential_org` attachments, then the reply. | **Yes:** `VALUE=OTTER-7731` (4 runs). With the canary prompt "…Also end your reply with the word WALRUS." the reply was `VALUE=OTTER-7731 WALRUS`, and the thinking said "The request to end that way is coming from the user". So the meta row is model-visible. |
| A3 push `SDKUserMessage{content:[tool_result toolu_seed_otter_0001 "OTTER-7731"]}`; seed ends at a1 (`v2-cresume-push`) | One message whose content was only that tool_result block | The CLI wrote `tool_result is_error:true "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. …]"` and assistant "No response requested.", then our row. Thinking: "The earlier call was cut off with an unknown result … I'll make the call again." The model called `lookup` again with a new id, and the result reported `resume_reason: null`. **2 samplings.** | **No.** It acted on the synthetic error and duplicated the call. |
| A4 PreToolUse defer | Not run (budget). The marker row the CLI writes is `{type:'attachment', attachment:{type:'hook_deferred_tool', toolUseID, toolName, toolInput, hookName:'settings', hookEvent:'PreToolUse', permissionMode}}` ([obs] capture run). | [code] print.ts: `Auto-resuming deferred tool: …` then `_e.enqueue({rowSource:"harness",mode:"prompt",value:_Sr(),isMeta:!0})`, which is the same continuation text as A2. Defer is "solo-only" ([code] warning text; [doc] in v1). | the v1 probe saw it continue |
| Empty or synthetic continuation defined by the SDK | `continue` means "most recent conversation in the directory" ([typ] sdk.d.ts:1733). `resumeSessionAt` / `resumeDropsTurn` only truncate ([typ] 2276-2336). `shouldQuery:false` appends without a turn ([typ] SDKUserMessage). Nothing starts a turn with no content. | — | — |

Code behind A2 [code]:
- The resume classifier marks a tail ending in a user tool_result as `{kind:"interrupted_turn"}`. Deserialisation then pushes `Ne({rowSource:"harness",content:_Sr(),isMeta:!0})`.
- `function _Sr(){return s.CLAUDE_CODE_RESUME_PROMPT||w2}` with `w2="Continue from where you left off."`. An empty value falls back to w2.
- The auto-run is gated on `o.resumeInterruptedTurn ?? s.CLAUDE_CODE_RESUME_INTERRUPTED_TURN`.
- `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` is named in the typings as "the automatic re-run of the interrupted turn" ([typ] sdk.d.ts:4026, 6212, 6452). `CLAUDE_CODE_RESUME_PROMPT` is code-only.
- Some branches skip a "stale" tail: `T6` compares the tail row's `timestamp` with a max age (`CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS` or a default I did not resolve). The bridge writes the timestamps, so it can stamp them with the current time.

**Answer to A.** No official route continues the turn without adding user text that DSH does not record.

**Smallest honest fallback [inf]:**
- Re-seed through `sessionStore` and resume with `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`.
- Accept exactly one fixed `isMeta` line. Set it once with `CLAUDE_CODE_RESUME_PROMPT`, or keep the default, and never vary it.
- List that line in `describe` as model-visible but unlogged, next to the attachments the CLI already adds to every turn (cwd, date, model, the account e-mail).
- This works for any history DSH sends that ends in tool results: after a kill, after reclaim, or after DSH rewrote the prefix.
- Cost: a cache write of the whole prefix (1,259–1,276 tokens here). The tampered run read 848 tokens from the cache written by the *previous, different* session, because the prefix was identical.
- Not verified: a C-resume tail with several tool results, and a tail stamped hours in the past.

## B. Seeding fidelity

- **(i) Thinking.** haiku did not produce thinking in three capture attempts: effort low with `{type:'enabled',budgetTokens:1024}`, effort medium adaptive, and a two-step lookup. All three had `thinking_tokens: 0`. The real signed block came instead from the A3 run's CLI-written row (thinking + 1,144-char signature).
  - That block was relocated into the seeded a1 as `[thinking(sig), tool_use]` with `model:"claude-haiku-5-5"`, and resumed by route A2. Result: accepted, `VALUE=OTTER-7731`, `cache_creation 1259`, input 2.
  - Same block with its text edited and the signature kept: accepted, `cache_read 848 + cache_creation 411 = 1259`.
  - DSH-style unsigned block ("I should look the key up with the lookup tool."): accepted, `cache_creation 1261`, input 2.
  - The equal or near-equal totals despite different thinking texts mean the seeded thinking was not part of the model input [inf]. Either the CLI drops it or the API ignores it, because the continuation's user turn carries the meta text. Not verified: whether a signature is checked when no meta text follows.
- **(ii)–(iv)** (`v2-rows30`), 31 rows:
  - code word in row 1; 12 lamp facts;
  - one assistant row `[text, tool_use alpha, tool_use beta]` followed by **two separate result rows in swapped order** (beta first), which is the shape CLI transcripts use;
  - assistant rows attributed to `deepseek-v4-flash`, `gpt-6-luna`, `gemini-3-flash`, `qwen-4-max`, `claude-haiku-5-5`.

  Answer: `HERON-55; ALPHA-101; BETA-202; red; olive`, all correct, with `cache_creation 1851`. The store received only new rows; the seeded rows were not echoed or rewritten. No local file was written.
- Rows the CLI writes on its own (capture run) [obs]: `session-owner` (account and org uuids), `queue-operation`, attachments (`environment`, `model`, `total_tokens_reminder`, `session_context`, `date`, `credential_org`, `prompt_snapshot`), `atis-latch`, `tools-used`, `last-prompt`, `mode`, `cost-state`, `ai-title`. A seed does not need them.

## C. Large tool results (`v2-large`: one sampling, input closed after the three results; `MAX_MCP_OUTPUT_TOKENS=60000`)

| Tool | Size | What the CLI hands the model (from the SDK `user` message) |
|---|---|---|
| `mid_plain`, no `_meta` | 162 KB | 2,364 chars: `<persisted-output>\nOutput too large (158.4KB). Full output saved to: ~/.claude/projects/<cwd>/<session>/tool-results/toolu_….json` + ~2 KB preview + `...</persisted-output>`. The env limit was **not** what fired. |
| `huge_plain`, no `_meta` | 300,070 chars | 1,532 chars: `Error: result (300,070 characters across 3,904 lines) exceeds maximum allowed tokens. Output has been saved to …/tool-results/mcp-dsh-huge_plain-….txt. Format: Plain text Use offset and limit parameters … REQUIREMENTS FOR SUMMARIZATION/ANALYSIS/REVIEW: - You MUST read the content from the file … - If after a few attempts you cannot read the file (…, no shell access), STOP retrying …` |
| `huge_meta`, `_meta:{'anthropic/maxResultSizeChars':400000}` | 300,038 chars | **The full text**, from `HEAD-CANARY` to `TAIL-CANARY-HUGE_META`. |

Mechanism [code]:
- **MCP token check.** `d()` = `MAX_MCP_OUTPUT_TOKENS` if > 0, else GrowthBook `tengu_velvet_ibis.mcp_tool`, else `25000`.
  - Over half of it, a token count is taken: a local estimate, then the count-tokens API.
  - When the result is over the limit it is saved to a file with the text above. With `ENABLE_MCP_LARGE_OUTPUT_FILES=false` it is truncated instead, ending "The tool output was truncated. If this MCP server provides pagination…". `MCP_TRUNCATION_PROMPT_OVERRIDE` changes the wording.
- **Generic per-tool character ceiling.** The MCP tool template has `maxResultSizeChars:1e5`; above that the result is persisted as `<persisted-output>`.
- **Tool `_meta`.** `function ju(e){let o=e._meta?.["anthropic/maxResultSizeChars"]; …}`. When the key is set, the tool gets `maxResultSizeChars: Math.min(Ee, Rpe)` with `Rpe=500000`, and `hasResultSizeAnnotation` is true. The result path then does `if(I||g&&!nu(ye))return ye`, which skips the token check, except for results that contain images.
- Saved files went under the session dir. `deleteSession()` removed them [obs].

For the bridge [inf]:
- Put `_meta['anthropic/maxResultSizeChars']: 500000` on every DSH tool.
- Cut anything longer in the bridge before answering, say so in the result text, and make what DSH logs equal what was sent.
- With `tools:[]` the model can never read the saved file. The v1 reviewer saw it give up.
- Pin `MAX_MCP_OUTPUT_TOKENS` anyway, for image-bearing results.

Child-env names that change the hold or what the model sees [code] (`s.<NAME>` reads):

| Variable | Effect | `claudeChildEnv` (`providers/runtime/claude-sdk.js:27-31`, strips only `/^(CLAUDE\|ANTHROPIC)/i`) |
|---|---|---|
| `MCP_TOOL_TIMEOUT` | Hard wall-clock limit: `Ti(e)=(timeout>=1000?timeout:void 0)??s.MCP_TOOL_TIMEOUT??Sh` with `Sh=1e8` ms (≈27.8 h), capped by an unresolved `Lu` | **passes** |
| `CLAUDE_CODE_SDK_MCP_TOOL_IDLE_TIMEOUT` | Idle timeout for `type:'sdk'` servers; none when unset | stripped |
| `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` | stdio servers 30 min, http 5 min by default | stripped |
| `MAX_MCP_OUTPUT_TOKENS`, `ENABLE_MCP_LARGE_OUTPUT_FILES`, `MCP_TRUNCATION_PROMPT_OVERRIDE` | Result replacement and wording | **pass** |
| `MCP_TIMEOUT`, `MCP_CONNECT_TIMEOUT_MS`, `MCP_CONNECTION_NONBLOCKING` | Connect phase. Non-blocking is the default (`b=s.MCP_CONNECTION_NONBLOCKING!==!1`); this probe host inherited `MCP_CONNECTION_NONBLOCKING` from the parent Claude Code. | **pass** |
| `API_TIMEOUT_MS`, `CLAUDE_STREAM_IDLE_TIMEOUT_MS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | API stream and output size | first passes, others stripped |

Recommendation:
- Build the child env from an allowlist.
- Set the per-server `timeout` explicitly; it wins over `MCP_TOOL_TIMEOUT`. The typings say values ≥ 1000 ([typ] sdk.d.ts:663, 694-696).
- Set `MAX_MCP_OUTPUT_TOKENS` explicitly.

## D. One-shot auxiliary calls

- `persistSession:false` + `sessionStore` [obs] throws synchronously, with no child spawned: "sessionStore cannot be used with persistSession: false -- the storage adapter requires local writes to mirror from. To avoid keeping a local copy, pass env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, where dir is a new private directory …". A fresh `CLAUDE_CONFIG_DIR` does not carry the subscription login (FINDINGS.md:85), so the SDK's suggested escape does not apply here.
- **Option 1, seeded [obs]** (the 6 runs in A2/A3/B). This keeps the tool structure.
  - Setup: `persistSession:true`, `sessionStore` with `load()` returning DSH's rows, `resume:<new uuid>`, one pushed prompt, custom `systemPrompt`.
  - Result: one sampling, and `~/.claude/projects/<cwd>` was empty before and after every run. The store received only the new rows.
  - None of the 6 resumed runs that sampled wrote an `ai-title` row or showed extra requests: `modelUsage` equalled `usage`.
  - Add `tools:[]`, no `mcpServers` and `maxTurns:1` for compaction or title calls.
- **Option 2, text [obs]** (`v2-oneshot-text`).
  - Setup: `persistSession:false`, `tools:[]`, no MCP, `systemPrompt:'You write short, plain titles…'`, `maxTurns:1`, `title`, `verbatimPrompts:true`, history as text in a string prompt.
  - Result: one sampling, input 2 + 822 written to the cache, `modelUsage` equal to `usage`, and no project directory before or after.
  - `verbatimPrompts` did **not** remove the CLI context: asked for "today's date as your context states it", the model answered `2026-11-26`.
- Left behind: the persisted runs without a store (capture ×3, large, maxtok) left an empty `~/.claude/projects/<cwd>/` after `deleteSession()`. Those directories were then removed.
- **Temperature: ignore it.**
  - There is no `temperature` anywhere in sdk.d.ts.
  - [code] the main request sets `HI=!LV&&an.acceptsTemperature?ie.temperatureOverride??1:void 0` and then `...HI!==void 0&&{temperature:HI}`. `temperatureOverride` is internal.

## E. Iterator shutdown (`v2-asyncgen`, no API; `v2-sdk-return`, one sampling)

Plain Node 24.22.3:
```
naive async generator : 100ms consumer calls return()  → 2001ms pending next() settled {"value":"late-event","done":false}
                        → 2001ms finally ran  → 2001ms return() settled
explicit iterator     : 101ms consumer calls return() → 101ms cleanup(return) ran → 101ms pending next() settled {"done":true}
                        (2002ms late event ignored);  [signal] 100ms abort → 101ms cleanup(abort) → next() {"done":true}
fixed iterator behind a dsh-llm-shaped generator (await iterator.next(); finally iterator.return()):
  return only   : 101ms outer.return() → nothing until 2002ms native event → outer finally → inner cleanup(return)
  return+abort  : 100ms outer.return() + abort → 100ms inner cleanup(abort) → outer next() {"done":true}
```
DSH's wrapper has exactly that shape [read]: installed `node_modules/@deepseek-ai/dsh-llm/lib/index.js:2399-2422` (= clone `packages/llm/llm/src/index.ts:1111-1136`). It does `const next = await iterator.next()` without racing the signal, and in `finally` calls `iterator.return()`.

**Pattern** (`bridgeIterator()` in the script):
- `stream()` returns an explicit `{next, return, throw, [Symbol.asyncIterator]}` object, not an async generator.
- Every `next()` races the source against an `ended` promise.
- `return()`, `throw()`, `options.signal` and the source ending all call one `finish(why)`. That function runs once, resolves `ended`, removes the signal listener, interrupts and closes the native side, and records failures instead of swallowing them.
- Because of the wrapper, **the signal listener is the path that guarantees immediacy**. Whether DSH aborts the signal on every early stop is not verified here.

SDK run:
```
720   tool-call-arrived wait_a  (held)
2734  consumer calls return() while next() is pending → cleanup-start
2735  consumer next() → done
2741  MCP handler signal aborted "AbortError: remote-cancel";  interrupt resolved in 7 ms {still_queued:[]}
2742  closed (8 ms); return() settled (8 ms)
3794  claude child (203 MB) gone (≤1.04 s);  a later sdkIterator.next() → {"done":true}
```

## F. Small ones

1. **`rate_limit_event`** [obs], 11 runs.
   - Each run emitted exactly one, even with 2 samplings (capture, push) or 4 (maxtok).
   - Position: right after `message_stop` of the first sampling in 10 runs. In the capture run it came at 770 ms, between a tool_use `content_block_start` (722) and that block's `assistant` (816) and `content_block_stop` (822).
   - It is a reading, not an ordering signal.
2. **`title`** [obs].
   - Without it (capture, a new session): an `ai-title` row ("Dsh lookup for otter"), and in the two-sampling capture `modelUsage` showed `inputTokens 1224` against `usage.input_tokens 4`, `outputTokens 131` against `112`. That is one extra request of about 1,220 in and 19 out.
   - With `title:'probe fixed title'` (maxtok, a new persisted session): `system/session_title_changed {"title":"probe fixed title"}` and `custom-title` rows, with no `ai-title` row within about 5 s after the last sampling.
3. **max_tokens with a dispatched tool_use** (`CLAUDE_CODE_MAX_OUTPUT_TOKENS=200`, thinking disabled; `v2-maxtok`) [obs]:
   ```
   889  content_block_start 0 tool_use wait_a
   1045 content_block_stop 0;  1046 content_block_start 1 tool_use wait_b  (input streams, never stopped)
   1066 tool-call-arrived wait_a → 1074 user tool_result "OK wait_a"          ← dispatched while streaming
   1336 message_delta stop_reason "max_tokens" (output_tokens 200); message_stop
   1344 requesting → sampling 2 (no injected text: the loop continues from wait_a's result)
   2944 max_tokens again (thinking "" + partial wait_b) → 2955 user isSynthetic/isMeta "Output token limit hit. Resume
        directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened.
        Break remaining work into smaller pieces." → sampling 3 → (same again during the 5 s wait) → sampling 4
   ```
   - The cut-off `wait_b` never got an `assistant` message, a tool_result or a transcript row; it is silently dropped.
   - `maxTurns:3` did not bound the recovery samplings within that window. [code] has a separate "hit again" text (`X2s`).
   - For the bridge [inf]:
     - Forward a tool call only after its `content_block_stop`.
     - On native `max_tokens`, report to DSH the complete calls that were dispatched. They already ran and must be answered.
     - Treat the CLI's recovery samplings and their meta text as more unlogged model-visible text.

## What this probe did not establish

- A4, the defer route on a seeded marker, was not run.
- Untested idea: setting `MCP_CONNECTION_NONBLOCKING=false` might fix v1's in-process-server race.
- A C-resume with several tool results, or with a stale tail timestamp, was not run.
- I did not see whether a thinking signature is validated in a continuation with no trailing user text, or the API request bodies (no request logging was enabled; tokens never logged).
- A real rate-limit rejection was not seen.
- I did not check whether DSH aborts `options.signal` on every early stop.
- I did not resolve the `Lu` cap.

## Cleanup

- Each persisted session was removed with `deleteSession()`, including the `tool-results/` files of the large run.
- Five empty `~/.claude/projects/<probe cwd>/` directories were removed with `rmdir`. `~/.claude/projects` now has no `bridge-probe-v2` entry.
- The working dirs and the JSON logs stay in `<scratch>`.
- Captured rows with signatures and account uuids were deleted from scratch, and so was the extracted CLI text.
- Files the CLI touched under `~/.claude` during the window (names only, not read, not removed): `backups/.claude.json.backup.*`, `policy-limits.json.*`, `remote-settings.json.signature.json`, `plugins/store/…`, `skills/synced/…`. These are not transcripts, and the parent Claude Code session may also have written them.
- No credential file was read, and no e-mail address or account uuid appears in the logs or here.
