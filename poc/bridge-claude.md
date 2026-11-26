# Model bridge probe: Claude (Agent SDK)

Runtime: `@anthropic-ai/claude-agent-sdk` 0.3.332 with its bundled Claude Code 2.1.332, driven from Node 24. The account was the owner's own, already logged in under the default `CLAUDE_CONFIG_DIR` (plan "Claude Team"). Probe script: `poc/bridge-claude.mjs`. Every run had a fresh empty cwd under the session scratch dir, and its JSON logs were written to `<scratch>/bridge-probe/claude/out/` (outside the repo; the scratch dir may be wiped).

Labels: **[obs]** observed in a run here. **[typ]** read in `sdk.d.ts`. **[doc]** read in the public docs (code.claude.com/docs/en/hooks). **[code]** read in the CLI's bundled JS (plain text inside the binary). Anything marked **[obs]** was seen, not inferred.

Model usage: **9 main-loop model requests**, all `claude-haiku-5-5` (the alias `haiku`) at effort `low` with one-line prompts. The runtime also made **2 requests of its own** (about 1.2k input tokens each). They show in `result.modelUsage` but not in `result.usage`, and are probably session-title generation. The SDK's own estimate for everything is about $0.002 at list price. Every `rate_limit_event` reported `status: "allowed_warning", rateLimitType: "seven_day"`, so this account's weekly window was already at the warning level before these probes.

## Capability table

| Question | Answer | Evidence |
|---|---|---|
| Host-defined tools with raw JSON Schema | Yes. Pass a raw `@modelcontextprotocol/sdk` `Server` as `mcpServers.x = {type:'sdk', name, instance}`; zod is not needed. The model sees the tools as `mcp__<server>__<tool>`. | [obs] |
| Call carries the model's tool-call id | Yes: `request.params._meta["claudecode/toolUseId"]` equals the API `toolu_…` id. The call also carries the MCP request id and an AbortSignal. | [obs] |
| Hold a call pending for minutes, then continue the same turn | Yes. A call held 130 s was answered and the turn continued. The default for SDK servers is "effectively unbounded". | [obs] [typ] |
| Per-server tool-call timeout | `timeout` (ms) on the server config. It is a hard wall-clock limit; progress notifications do not extend it. Below 1000 ms the value is ignored. | [obs] [typ] |
| Parallel calls in one message | They are dispatched while the message is still streaming. Tools annotated `readOnlyHint: true` run concurrently; other tools run one at a time, each after the previous batch has finished. | [obs] |
| Error result | `isError: true` reaches the model as a `tool_result` with `is_error: true` and the text. | [obs] |
| Remove built-in tools | `tools: []` leaves only the host's MCP tools in `system/init.tools`, and `canUseTool` was asked only about MCP tools. | [obs] |
| Replace the system prompt | Yes: a string `systemPrompt` replaces Claude Code's prompt (52 tokens counted). The CLI still adds its own context as `<system-reminder>` blocks: cwd/OS, model identity, date, token budget, and the account e-mail. | [obs] |
| Streaming text / reasoning / tool arguments | Raw Anthropic stream events (`includePartialMessages`): `text_delta`, `thinking_delta` (summarised text) plus `signature_delta`, and `input_json_delta` (incremental). | [obs] |
| Usage and actual model | `message_start` / `message_delta` usage, `result.usage` (main loop, per turn), and `result.modelUsage` keyed by the resolved model id. | [obs] |
| Model and effort at start; change later | `model` and `effort` options (observed as `output_config.effort:"low"`). `setModel()` and `applyFlagSettings({effortLevel})` exist but were not tested. | [obs] [typ] |
| Interrupt a turn with a pending external call | `interrupt()` resolved in about 10 ms. The handler's signal aborted, the model gets a synthetic rejected `tool_result`, and the process stays usable. | [obs] |
| One process, several sessions | No. One `query()` is one CLI child, about 205–225 MB RSS, alive between turns. | [obs] [typ] |
| Seed a session from a host-supplied transcript | Yes, through `sessionStore.load()` (alpha). Minimal synthesized user/assistant/tool rows, attributed to a foreign model, were accepted and the model used them. | [obs] |
| Resume the runtime's own session in a new process | Yes. The prompt cache hit across processes (1-hour TTL on this plan). | [obs] |
| Official "pause at a tool call, resume later" | A PreToolUse hook answering `permissionDecision: "defer"` gives `stop_reason: "tool_deferred"` and `deferred_tool_use`; a later `resume` re-fires the hook and runs the call. It works only for a single tool call per message, and the process exits at each deferral. | [obs] [doc] |
| Failure signals | `assistant.error` enum, `rate_limit_event` with `status:'rejected'`, `system/api_retry`, `auth_status`, `result.is_error`, and `credential_expires_at`. Process death makes the iterator throw. | [typ] [obs] |

## 1. External tools

**How tools are supplied [obs].** `makeServer()` in the script builds a low-level MCP `Server`:
- `tools/list` returns `{name, description, inputSchema: <JSON Schema>, annotations?, _meta:{'anthropic/alwaysLoad':true}}`.
- `tools/call` resolves whenever the host decides.
- The SDK only calls `instance.connect(transport)`, so a plain `Server` works where the typings say `McpServer` ([code]: `connectSdkMcpServer` → `t.instance.connect(n)`).
- `system/init` listed `tools: ["mcp__dsh__fail_now","mcp__dsh__wait_a","mcp__dsh__wait_b","mcp__dsh__wait_c","mcp__short__slow_short"]` and `mcp_servers: [{name:"dsh",status:"connected",source:"sdk"}, …]`.

**Shape of an arriving call [obs]:**
```
tool-call-arrived {"server":"dsh","tool":"wait_a","args":{"label":"a"},"toolUseId":"toolu_014arTitTTbUQDETcgEjbwny",
  "metaKeys":["progressToken","claudecode/toolUseId"],"extraKeys":["signal","sessionId","_meta","sendNotification","sendRequest","authInfo","requestId","requestInfo",…]}
```
The id equals the `id` in the stream's `content_block_start` for that tool_use block. A DSH `ToolCallId` can therefore be the Anthropic id itself.

**Long hold, timeout and error result.** Run `tools`: one assistant message held five calls (stream timestamps in ms).
```
   998 tool-call-arrived wait_a      (readOnlyHint)   ← block 0 complete; message still streaming
  1106 tool-call-arrived wait_b      (readOnlyHint)
  1246 tool-call-arrived slow_short  (readOnlyHint, server timeout 3000)
  1469 message_delta stop_reason "tool_use"; message_stop
  4252 user tool_result is_error:true "MCP server \"short\" tool \"slow_short\" timed out after 3s"
  4253 handler signal aborted: "SdkError: Request timed out"   (its late answer at 11250 ms was discarded)
 26113 user tool_result wait_b  [{"type":"text","text":"B-OK label=b"}]
 31000, 60995, 90998, 120996  tool_progress (heartbeat every 30 s while a call is pending)
131011 user tool_result wait_a  "A-OK label=a held=130s"
131020 tool-call-arrived wait_c      (no annotation)   ← only now
156040 tool-call-arrived fail_now    (no annotation)   ← only after wait_c finished
156049 user tool_result is_error:true "fail_now refused label=f"
156055 system/status requesting       ← one request with all five results
156692 assistant text: "dsh wait_a: A-OK label=a held=130s\n…short slow_short: MCP server \"short\" tool \"slow_short\" timed out after 3s\n…dsh fail_now: fail_now refused label=f"
```
Findings from this run:
- Calls are dispatched as each tool_use block closes, before the message ends.
- Calls without `readOnlyHint` are serialized behind everything before them.
- The model sees the results only when every call of the message has finished.
- A result with `isError` arrives as a `tool_result` with `is_error: true` carrying the text; normal content arrives as content blocks.
- **[typ]** `createSdkMcpServer` JSDoc: "Tool calls are bounded by the MCP tool-call timeout — `options.timeout` (ms) for this server, else the MCP_TOOL_TIMEOUT env var, effectively unbounded by default."

## 2. Built-in tools and the system prompt

- **[obs]** With `tools: []`, `settingSources: []`, `strictMcpConfig: true` and a `canUseTool` that denies everything but `mcp__dsh__*` / `mcp__short__*`:
  - only the probe tools existed;
  - `canUseTool` was called once per MCP call and never for a built-in tool;
  - nothing was auto-approved.
- **[typ]** `disallowedTools` also removes tools from the model's context. `permissionPrompts: 'none'` denies anything that would prompt.
- **[obs]** A string `systemPrompt` replaces the default prompt: `getContextUsage()` reported `system_prompt: 52 tokens` (our one sentence) and `mcp_tools: 274`.
- **[obs]** The prompt is not the only context the model gets. The transcript shows these attachments sent with the first user turn:
  - environment (cwd, platform, OS);
  - "You are powered by the model named Haiku 5.5…";
  - `<total_tokens>15000000 tokens left</total_tokens>`;
  - the date;
  - a `session_context` block with the account's e-mail address.
- **[typ]** `verbatimPrompts` / `client_composed` skip the turn-start attachment pass ("most of that context arrives after the turn's first tool call"). Not tested.
- **[typ]** `systemPrompt` is snapshotted by default: it is recorded on the first request, and "a different `append` or `prompt` passed on a later launch of the same session is ignored until compaction". Pass `{type:'custom', prompt, snapshot:false}` for a prompt that DSH may change.
- **[code]** Requests are sent with `max_tokens: 128000` and `context_management: clear_thinking keep all`.

## 3. Streaming: one tool-using turn

Ordered event sequence from run `tools` [obs] (`stream_event` = `SDKPartialAssistantMessage`, the raw Messages API stream):
```
system/init {model:"claude-haiku-5-5", tools:[…], session_id}      (once per process)
system/status {status:"requesting", user_message_uuids:[…]}
stream_event message_start {message.model:"claude-haiku-5-5", usage:{input_tokens:2, cache_creation_input_tokens:1650 (1h), …}}
stream_event content_block_start {index:0, content_block:{type:"tool_use", id:"toolu_014a…", name:"mcp__dsh__wait_a"}}
stream_event content_block_delta input_json_delta "" / "{\"label\": \"a" / "\"}"          ← incremental arguments
assistant {message.content:[that tool_use block, complete], stop_reason:null}            ← arrives BEFORE content_block_stop
stream_event content_block_stop {index:0}
 … same for indexes 1–4 …
stream_event message_delta {stop_reason:"tool_use", usage:{output_tokens:266, output_tokens_details:{thinking_tokens:0}}}
stream_event message_stop
rate_limit_event {status:"allowed_warning", rateLimitType:"seven_day"}
(canUseTool → MCP calls → tool_progress heartbeats → one `user` message per finished tool_result)
system/status requesting → message_start → [content_block_start thinking → thinking_delta… → signature_delta]
  → content_block_start text → text_delta… → assistant → message_delta {stop_reason:"end_turn"} → message_stop
result {subtype:"success", stop_reason:"end_turn", terminal_reason:"completed", usage, modelUsage:{"claude-haiku-5-5":{…}}, total_cost_usd}
```
- Reasoning **[obs]** (runs `defer-resume --stdio` and `cancel`):
  - `content_block_start {type:"thinking"}`, then about 20 `thinking_delta` chunks of summarised text arriving in about 5 ms, about 1 s after `message_start`;
  - then `signature_delta`;
  - `system/thinking_tokens {estimated_tokens…}` frames accompany them.
- At effort `low` the first turns used no thinking (`thinking_tokens: 0`).
- Also seen: `command_lifecycle` (queued/started/completed/cancelled), which is not in the typings.

## 4. Session lifecycle

- **Start [obs].** `model: 'haiku'`, `effort: 'low'` and `thinking: {type:'adaptive', display:'summarized'}` resolved to `claude-haiku-5-5` and `output_config.effort:"low"` (seen in the persisted request record).
- **Follow-up [obs].** Push another `SDKUserMessage` into the input iterable. The `session_id` stays the same and the prompt cache is read (`cache_read_input_tokens: 1185`).
- **Message during a turn.** Already measured in FINDINGS.md: `priority:'next'` folds into the running turn at a tool boundary. `'now'` is not described in the typings and was not tested.
- **Cancel with a pending external call [obs]** (run `cancel`; `interrupt()` sent 5 s after the call arrived):
```
5924 interrupt-sent
5934 handler signal aborted: "AbortError: remote-cancel"        (the handler's later return value is discarded)
5934 interrupt resolved {still_queued: []}
5936 user tool_result is_error:true "The user doesn't want to proceed with this tool use. The tool use was rejected … Correction to the text
     above: this call was stopped while running, not refused before it ran. It may have run in part or in full … The instruction to stop and wait still stands."
5937 user text "[Request interrupted by user for tool use]"
5939 result {subtype:"error_during_execution", is_error:true, stop_reason:"tool_use", terminal_reason:"aborted_tools"}
```
  The process stayed alive at 209 MB. The next message ran in the same session, and the model answered from that synthetic error ("No confirmation came back…").
- **Close [obs].** After `close()` the child was gone within 3 s.
- **Between turns [obs].** One `claude` child per `query()`, 204–223 MB RSS. **[typ]** A pre-warmed spare holds "roughly 230–260 MB".
- **One process, several sessions.** No: each `query()` spawns its own child, and resume binds that child to one session. **[typ]** `prewarm()` / `startup()` only save start-up time.
- **Account binding.** `options.env` replaces the child environment (**[typ]**), so set `CLAUDE_CONFIG_DIR` per account there. FINDINGS.md already showed that an empty config dir does not inherit the default login.

## 5. Seeding history; resume after restart

**Seeding [obs]** (run `seed`). A custom `sessionStore` returned four synthesized rows from `load()`. The rows were in the CLI's internal JSONL shape (`type`, `uuid`, `parentUuid` chain, `sessionId`, `timestamp`, `cwd`, `message`):
1. user: "Remember the code word ZEBRA-7, then tell me the time using the now tool."
2. assistant (`model: "deepseek-v4-flash"`): text plus `tool_use toolu_seed_0001 mcp__dsh__now {}`.
3. user: `tool_result "2020-02-02T02:02:02Z"`.
4. assistant: "It is 2020-02-02T02:02:02Z."

`query({resume: <that id>, sessionStore})` was then asked a new question; the model answered:
`Code word: ZEBRA-7; tool: mcp__dsh__now; returned: 2020-02-02T02:02:02Z`. The session id was preserved.
- Cost: the whole prefix (system, tools, seeded history, new prompt) was written to the cache once (`cache_creation_input_tokens: 1277`, 1h TTL). There was no extra model call.
- Caveats:
  - The entry format is undocumented and CLI-internal **[typ]**: "That union is CLI-internal and not part of the SDK API surface".
  - `sessionStore` is `@alpha` and needs `persistSession` left on.
  - Thinking blocks from other models (or DSH reasoning) cannot be replayed as signed thinking. They would have to be dropped or turned into text. Not tested.
- **[typ]** `forkSession(id, {upToMessageId})` and `resumeSessionAt` (+ `resumeDropsTurn`) truncate or fork the native session. They are cheaper than re-seeding when DSH forks or retries at a known point.
- The substitute when seeding is not used: put the prior conversation as text into the first user message. It costs the same tokens and is less faithful (no tool structure). Not tested.

**Resume after restart [obs].**
- `resume` in a new process works (runs `defer-resume --stdio` and `resume`). The prompt cache hit across processes (`cache_read_input_tokens: 1150` / `1184`).
- After a SIGKILL mid-call, the resumed transcript showed what the CLI had inserted before the new prompt:
  - a `tool_result` with `is_error: true` and the text "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]";
  - an assistant message "No response requested.".

## 6. Failure signals

- **Process dies mid-turn [obs]:**
  - `for await` threw `Error: Claude Code process terminated by signal SIGKILL`;
  - the pending handler's signal aborted with "This operation was aborted";
  - the persisted transcript ended at the dangling `tool_use` (see §5 for how resume repairs it).
- **Non-zero exit [obs]:** the iterator throws `Claude Code process exited with code 1`, after an error `result`.
- **Quota or rate limit [typ]**, not provoked here:
  - `rate_limit_event.rate_limit_info.status: 'allowed'|'allowed_warning'|'rejected'`, with `rateLimitType`, `resetsAt` (epoch s), `utilization` and overage fields;
  - `assistant.error: 'rate_limit'|'billing_error'|'overloaded'|…`;
  - text prefixes exported as `USAGE_LIMIT_ERROR_PREFIXES` ("You've hit your", "You're out of usage credits", …);
  - retries announce themselves as `system/api_retry {attempt, max_retries, retry_delay_ms, error_status, error}`;
  - `fallbackModel` can switch models on overload.
- **Login expired [typ]:**
  - `assistant.error: 'authentication_failed'` (also `oauth_org_not_allowed`, `account_on_hold`);
  - `auth_status` messages;
  - `result.credential_expires_at` (ISO) gives the end of the stored login's refresh chain ahead of time.
- **Result-level [typ]:** `result.is_error`, `api_error_status`, `errors[]`, and `terminal_reason` (`api_error`, `blocking_limit`, `prompt_too_long`, `aborted_tools`, `tool_deferred`, …).

## 7. Is the "suspended tool call" bridge sound? What is simpler?

**It works [obs].** A long-lived `query()` per DSH session with DSH's tools in an in-process MCP server can:
1. stream the model's tool calls (ids and incremental arguments) into the DSH stream;
2. end the DSH stream with `finish {kind:'tool-calls'}` once `message_delta.stop_reason === "tool_use"`;
3. keep the MCP calls pending without a timeout;
4. resolve them, matched by `claudecode/toolUseId`, when DSH's next `stream()` brings the tool results.

The same native turn then continues, and its next response streams into the new DSH stream.

What makes it fragile, and what each case needs:
1. **Tool scheduling.** Calls without `readOnlyHint` reach the host one at a time, each only after the previous call has been answered. The bridge must take the call list from the stream (all `tool_use` blocks up to `message_stop`), not from MCP arrivals. It can also declare every DSH tool `readOnlyHint: true` so all calls arrive together; that hint only affects scheduling, and DSH still approves. Observed: annotated calls arrived concurrently.
2. **Model-visible content DSH never logs.** It breaks DSH's "model-visible ⟺ logged" rule:
   - CLI reminders (cwd, date, model identity, token budget, the account e-mail);
   - synthetic texts on interrupt or crash;
   - "Continue from where you left off." on a deferred resume;
   - the CLI's own auto-compaction (`autocompact_buffer` 33000 tokens), independent of DSH's.
3. **History drift.** DSH resends the full history on every call: retries (`dsh-llm-retry` repeats the same request), compaction, forks, model switches and edits. The bridge must diff `messages` (by `MessageId`) against what the native session holds and continue only when the history is exactly "previous + tool results / new user message". Otherwise it has to fork (`forkSession` / `resumeSessionAt`) or re-seed through `sessionStore`, which means a full cache write each time.
4. **Abandoned calls.** If DSH never comes back (the session is closed or the user goes elsewhere), the native turn stays suspended in a 200+ MB process. The bridge needs an idle timeout that calls `interrupt()`, which leaves the rejected-tool text in the native history. A wait longer than the cache TTL (1 h here) costs a fresh cache write.
5. **DSH abort while calls are pending.** `options.signal` fires during a `stream()` call, but between streams nothing tells the bridge. The bridge has to treat "the next request's history lacks results for the pending ids" as a cancellation.
6. **System prompt changes.** These are ignored by default because of the snapshot. Use `snapshot: false`.
7. **Process per session per account** (about 210 MB each) and the `CLAUDE_CONFIG_DIR` binding. Crash recovery is resume, which inserts the "interrupted" `tool_result`; DSH's real result for that call can then only be given to the model as text.

**Official alternative: PreToolUse `defer` [obs] [doc].** It matches DSH's stateless seam more closely:
1. The hook answers `{permissionDecision:'defer'}`. The turn ends with `result {stop_reason:"tool_deferred", deferred_tool_use:{id:"toolu_01D1…", name:"mcp__dsh__now", input:{}}}`.
2. The CLI process exits, even with streaming input.
3. The next DSH `stream()` resumes in a new process with no prompt. The hook fires again for the same `tool_use_id` and answers `allow`, the MCP tool returns DSH's result, and the model continued. Observed answer: `DSH-RESULT-4242 (answered by the host after a process restart)`, with a cache read of 1150 tokens.

Limits of this mechanism:
- **[doc]** "Claude Code honors `defer` only … when Claude makes a single tool call in the turn". With several calls at once, `defer` "is ignored with a warning and the tool proceeds through the normal permission flow". Parallel DSH calls are therefore not covered.
- **[obs]** An **in-process SDK MCP server loses the race** on resume. The resume turn starts as the process boots (`command_lifecycle started` about 190 ms after spawn), before `mcpServerStatus()` first reported the server connected (216 ms). The run ends with `stop_reason:"tool_deferred_unavailable"` and "mcp__dsh__now isn't available, so its deferred call didn't run…". This happened on both tries; on the second, the input was closed only after the status said connected. The call was not dropped. A **stdio MCP server with `alwaysLoad: true` worked**, so the answer has to reach a separate MCP process (for example over a local socket).
- **[obs]** Every tool round costs one process start plus a transcript load (about 0.4 s to the first event here). The CLI also adds a meta user message, "Continue from where you left off.", after the tool result.

Possible combination (my inference, not tested): use `defer` for single-call rounds, the suspended-call bridge for messages with several calls, and `sessionStore` seeding to recover from history drift.

## Notes on this probe

- Nothing was written to the repo except this file and `poc/bridge-claude.mjs`. An early run wrote JSON logs to `poc/out/`; they were moved out to the scratch dir.
- The sessions the runtime persisted under `~/.claude/projects/` for the probe cwds (`defer`, `kill`, and an empty `memory/` folder for `tools`) were deleted with `deleteSession()` / `rmdir`. The `seed` run left no local file.
- No credential file was read. Logs mask e-mail addresses, and account/organization uuids are masked in the transcript dump.
