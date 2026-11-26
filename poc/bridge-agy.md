# Antigravity (`agy acp`) as a model bridge: probe results

Date 2026-11-26. `agy` auto-updated to **1.5.18** (`initialize.agentInfo.version: "1.5.18"`); FINDINGS.md was written on 1.5.17.
Probe: `poc/bridge-agy.mjs` (hosts a streamable-HTTP MCP server in-process whose calls it answers when it decides, plus a stdio MCP server that agy spawns; drives `agy acp` over stdio).
Raw outputs (JSON per scenario) and agy's own `--log-file` logs: `/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/bridge-probe/agy/out/` and `.../bridge-probe/agy/run-*/`.
Model: `gemini-4-neon-low` (`session/set_model`) for every turn. Each run used a new empty cwd `.../bridge-probe/agy/run-*/work`.

Labels: **[obs]** observed in this probe; **[log]** agy's own log file; **[read]** strings, embedded changelog or help text of the agy binary (not executed).

## Capability table

| Question | Answer for `agy acp` 1.5.18 | Evidence |
|---|---|---|
| Host supplies own tools per session | Yes: `session/new.mcpServers` with **stdio and http** servers (http works although `initialize` advertises no `mcpCapabilities`). The model sees them as `mcp_<server>_<tool>` | [obs] |
| Host receives call + args + id | Yes: MCP `tools/call` with args and `_meta` (`progressToken`, `antigravity.google/conversation_id` = ACP sessionId); ACP side shows `toolCallId` | [obs] |
| Keep a call pending for minutes | **No. Hard 3-minute limit**: `MCP tool call to server "probe-http" timed out after 3m0s: context deadline exceeded`. MCP progress notifications every 30 s did **not** extend it | [obs] T6, T7 |
| Raise the timeout | Not for ACP-supplied servers (no field in the ACP MCP server shape). `timeoutSeconds` exists for servers in `mcp_config.json` and in custom-agent `mcpServers` | [read]; untested for effect |
| Parallel calls of one step | Model emitted 5 calls in one step; agy ran them **strictly one after another**, each with its own permission request; the next `tool_call` appears only after the previous completes | [obs] T8 |
| Tool result / error flag | Text result reaches the model; `isError: true` → ACP `tool_call_update status:"failed"` with the text; model reported it as an error. A 37 KB result was accepted (model quoted its last line) | [obs] T8 |
| Remove built-in tools | **Not for the default agent**: `disableBuiltInTools` is recognised but ignored (`Session asked to disable built-in tools; not supported by the default agent yet, keeping them`) | [log] |
| Replace system prompt | Default agent: **append only** (`_meta.antigravity.systemPrompt.append` works). A project custom agent (`--agent`) replaces it and drops built-ins, **but then no MCP tools are exposed** (3 configurations tried) | [obs] |
| Streaming text / reasoning | `agent_message_chunk` (coarse, 1–5 chunks per answer); `agent_thought_chunk` = short summaries, not raw reasoning | [obs] |
| Tool-call args streaming | No; `tool_call` carries the whole `rawInput` | [obs] |
| Usage / model used | `session/prompt` result `usage {inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens}`; `usage_update {used,size}` = context fill. Model only via `config_option_update` (`model`, `thought_level`), not per turn | [obs] |
| Cancel | `session/cancel` → in 3 ms MCP server gets a cancellation (`context canceled`), tool_call `failed`, prompt returns `stopReason:"cancelled"` with usage | [obs] T9 |
| Resume after restart | `session/load` replays history (user text, tool calls with final status, agent text); `session/resume` attaches without replay. Both work in a new process | [obs] |
| Seed from foreign transcript | No ACP method. Only substitute: send the transcript as text in the first prompt | [obs: no method in initialize/sessionCapabilities] |
| Several sessions per process | Yes (default). `--process-per-session`: one front + one worker per session | [obs] |
| Account binding | `HOME` (empty HOME → `session/new` error `-32000 Authentication required`); `--app-data-dir` (FINDINGS) | [obs] |

Model turns used: **10** prompts reached the model (custom-agent tests 4, default-agent fallback 1, then 5 default-agent turns). 4 more prompts failed before any model call (executor construction errors, 0 tokens). Hidden extra calls: agy runs a safety monitor per tool call (`Monitor sir_flash_lite FINISHED: triggered=false, reason="..."` [log]).

## 1. External tools (MCP via `session/new.mcpServers`)

Request sent [obs]:
```json
{"cwd":".../work","mcpServers":[{"type":"http","name":"probe-http","url":"http://127.0.0.1:36585/mcp","headers":[]},
 {"name":"probe-stdio","command":"/usr/local/bin/node","args":[".../bridge-agy.mjs","mcp-stdio",...],"env":[]}],
 "disableBuiltInTools":true,"_meta":{"antigravity":{"systemPrompt":{"append":"Probe instruction: end every final reply with the exact word PAPAYA."}},"disable_built_in_tools":true}}
```
- Both servers are connected and `tools/list` is called **during** `session/new`, before its response (~1.1 s) [obs]. Client name `antigravity-client v1.0.0`, capabilities `elicitation`, `roots`. The http client also probes `/.well-known/oauth-protected-resource` [obs].
- Tool definitions are raw JSON Schema (`inputSchema`), so DSH `ToolSchema.parameters` can be passed through. Tools were marked `_meta: {"antigravity/alwaysLoad": true}` (changelog: otherwise MCP tools are loaded on demand) [read].
- The model sees `mcp_probe-http_probe_slow_echo`; agy adds a `toolSummary` argument to every MCP tool (`rawInput: {"text":"patience","toolSummary":"Slow echo probe"}`) and strips it before `tools/call` (server got `{"text":"patience"}`) [obs].
- A second `session/new` with identical `mcpServers` in the same process did **not** reconnect or call `tools/list` again; the stdio server was not spawned again [obs]. Connections are shared by configuration. The call's `_meta["antigravity.google/conversation_id"]` identifies the session, so one endpoint can route by it.

Permission: every MCP call (default mode) produces [obs]:
```json
{"method":"session/request_permission","params":{"sessionId":"ff47a05f-...","toolCall":{"toolCallId":"call_15791309954648781858",
 "name":"mcp_probe-http_probe_slow_echo","status":"pending","kind":"other","title":"Run mcp_probe-http_probe_slow_echo",
 "rawInput":{"text":"patience","toolSummary":"Slow echo probe"}},
 "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]}}
```
The probe answers `{"outcome":{"outcome":"selected","optionId":"allow"}}` only when `toolCall.name`/`title` names one of its tools and `kind` is not execute/edit/delete/move/fetch; everything else gets `deny`. No `allow_always` option was offered. No built-in tool was requested during the probe.

Pending call and timeout [obs, T6: hold 330 s]:
```
t=9 133  mcp tools/call probe_slow_echo {"text":"patience"}
t=189 137 mcp call-aborted reason="context deadline exceeded"
t=189 137 tool_call_update status:"failed" rawOutput:"MCP tool call to server \"probe-http\" timed out after 3m0s: context deadline exceeded"
t=192 887 agent_message_chunk "...> Encountered error in tool execution: MCP tool call to server \"probe-http\" timed out after 3m0s ..."
t=193 132 session/prompt result {"stopReason":"end_turn", ...}
```
T7 repeated this with `notifications/progress` sent every 30 s (all 5 sent successfully): identical abort at 180 s [obs]. A 20–25 s hold works normally (T8: `ECHO:x (answered after 20s)` reached the model) [obs]. After the abort the turn **continues**: the model gets the error text, writes an answer and the turn ends; a later answer to the aborted call goes nowhere.

Parallel calls [obs, T8]: one model response with five calls (ids `call_144425891668570…`); execution timeline:
```
9 270 tool_call  slow_echo(x) → permission → tools/call → 29 850 result → 29 860 completed
29 863 tool_call slow_echo(y) → permission → tools/call → 50 567 result → completed
50 568 tool_call probe_fail   → permission → isError result → 51 348 failed "probe_fail: deliberate failure (z)"
51 349 tool_call stdio_echo   → permission → (stdio, 20 s) → 71 926 completed
71 926 tool_call probe_big    → permission → 72 770 completed
```
Never more than one call in flight; ~0.6–0.8 s between a result and the next call's permission request. Successful `tool_call_update completed` carries no output; `failed` carries `rawOutput` + `content`. The 37 200-byte result raised context use (`usage_update.used`) by only ~3.8 k tokens while the model still quoted the final line, so agy probably truncates large results (not verified).

## 2. Built-in tools and the system prompt

- `disableBuiltInTools` (top level) and `disable_built_in_tools` (`_meta`) were both sent; the log says `session_handlers.go:362] Session asked to disable built-in tools; not supported by the default agent yet, keeping them` [log]. The default agent keeps run_command, file edit, web, subagents, etc. Only the permission answer stands between them and the machine; the help text says `default` mode asks "before edits and commands", so read-only tools may run without asking [read]. The terminal sandbox is unavailable on this host: `Terminal sandbox unavailable: AppArmor restricts unprivileged user namespaces` [log].
- Append works: every default-agent answer ended with `PAPAYA` [obs]. Default-agent cost: ~10.4 k input tokens per model call for a one-line prompt (T9: `inputTokens 10393`; FINDINGS: ~9.5 k) [obs].
- Replacement exists only through a **project custom agent**: `.agents/agents/dsh-bridge.md` in the cwd, plus `agy acp --agent dsh-bridge`:
  ```
  ---
  name: dsh-bridge
  mainAgent: true
  subagent: false
  excludeDefaultComponents: true
  inheritMcp: true
  inheritCustomizations: false
  tools: []
  ---
  # Probe system prompt
  You are a probe agent ... Your codename is OKAPI. ...
  ```
  Result [obs]: answer `My codename is OKAPI.` and `list_resources, read_resource, manage_task` as its only tools, 650 input tokens, slash commands reduced from 13 to 3, no "keeping them" log line. The append still applied (`PAPAYA`).
  **But the MCP tools were missing** in all 3 configurations tried: `tools: []`; `tools` omitted; `excludeDefaultComponents: false` (2 295 input tokens) [obs]. That held both for ACP `mcpServers` and for an agent-level server (`mcpServers:` as a YAML list `- name/url/timeoutSeconds`, which connects at prompt time). MCP tools cannot be named in `tools`: the registry rejects every form tried (`probe_slow_echo`, `mcp_probe-http_probe_slow_echo`, `probe-http/probe_slow_echo`, `mcp(probe-http/*)`, `call_mcp_tool`, …) with `⚠ failed to construct executor: failed to resolve components: unknown component: tool "…" not found in registry` [obs]. Accepted names: built-ins such as `read_file`, `run_command`, `manage_task`, `write_to_file`, `edit_file`, `list_dir`, `search_web`, `read_url_content`, `ask_question`, `invoke_subagent`, `define_subagent`, `generate_image`, `finish` [obs].
- An invalid agent file (`mcpServers` written as a map) is **silently replaced by the default agent**. Only the log says `Agent "dsh-bridge" not found, falling back to default`, and that prompt then ran with all built-ins (10 520 input tokens) [obs/log].

## 3. Streaming: one tool-using turn (T9 / T6, default agent)

```
→ session/prompt {sessionId, prompt:[{type:"text",text}]}
← session/update session_info_update {title:"Call Probe Slow Echo"}            (+1.3 s)
← session/update agent_thought_chunk {content:{type:"text",text:"<1–2 sentence summary>"}}   (sometimes)
← session/update usage_update {used:10504,size:1048576}
← session/update tool_call {toolCallId,name:"mcp_probe-http_probe_slow_echo",status:"in_progress",kind:"other",title,rawInput}
← session/update tool_call_update {status:"pending"}  +  ← request session/request_permission {...}
→ result {outcome:{outcome:"selected",optionId:"allow"}}
← session/update tool_call_update {status:"in_progress"}       → MCP tools/call (+6 ms)
← session/update tool_call_update {status:"completed"|"failed", rawOutput?, content?}
← session/update agent_thought_chunk / agent_message_chunk ×n
← session/update usage_update {used:...}
← response {stopReason:"end_turn"|"cancelled", usage:{inputTokens,outputTokens,cachedReadTokens,cachedWriteTokens,thoughtTokens,totalTokens}}
```
- Thoughts are summaries: e.g. `thoughtTokens: 222` but a ~25-word thought text [obs].
- No per-turn model id. After `session/set_model gemini-4-neon-low` the configuration reads `model: gemini-4-neon`, `thought_level: low`; the log says `Switching model ... to: Gemini 4 Neon (Low)` [obs/log].
- Errors that stop a turn early come as **text plus `end_turn`**, not as a JSON-RPC error: `agent_message_chunk "\n⚠ failed to construct executor: ..."`, then `{"stopReason":"end_turn"}` without `usage` [obs].

## 4. Session lifecycle

- Model and effort: `session/set_model {modelId:"gemini-4-neon-low"}` sets both; `session/set_config_option {configId:"thought_level",value:"low"}` also works and returns `configOptions` [obs]. Modes: `default` / `accept-edits` / `plan` (plus `auto` "wherever the CLI itself offers Auto mode") [read].
- Follow-up message: a new `session/prompt` on the same `sessionId` (FINDINGS; and the loaded sessions below).
- Message while a turn runs: queues as the next turn (FINDINGS, a turn without tools). Not re-tested while a tool call was pending (turn budget). The changelog advertises "steering a running turn by sending another prompt", and the CLI's `queuedMessages` setting defaults to `Queue` [read].
- Cancel with a pending external call: see table; the MCP request is cancelled at once and the prompt resolves `cancelled` [obs]. Answering the cancelled call 4 s later had no visible effect [obs].
- Close: `session/close` → `ForceStopCascadeTree` [log]; with `--process-per-session` the worker and its stdio MCP child exit [obs].
- Processes [obs]: single process ~200 MB RSS serving all sessions, plus each stdio MCP child. With `--process-per-session`, front ~140 MB plus a worker of ~190 MB per session, each with its own MCP children; a second `session/new` started a second worker.
- Account binding: with `HOME=<empty dir>`, `initialize` succeeds and `session/new` fails `{"code":-32000,"message":"Authentication required"}` [obs]. agy writes `~/.gemini` into that HOME (864 KB) [obs].

## 5. History seeding and resume

- No ACP method takes a transcript: `initialize` lists only `sessionCapabilities {resume, close, load, list, additionalDirectories}` [obs]. The binary contains `ImportConversation` / `ForkConversation` server internals, but no ACP method exposes them [read].
- The only substitute is a prompt that carries the transcript as text. That was not run, to stay within the turn budget. It costs the transcript's tokens once, on top of the ~10 k default prompt. Prior tool calls become plain prose, and the native session afterwards holds the seed as one user message.
- Resume after restart [obs]: a new `agy acp` process with `session/list` lists persisted sessions (with title and cwd, across cwds). `session/load {sessionId,cwd,mcpServers,_meta}` replays `user_message_chunk`, `tool_call` (final status `failed`), and `agent_message_chunk` before its response, in ~25 ms. `session/resume` returns without replay. MCP servers must be passed again and are reconnected. Persistence lives in agy's app-data dir (e.g. `_meta["antigravity.google/artifacts_dir"]: /home/alex/.gemini/antigravity-cli/brain/<sessionId>`). Whether the model actually remembers after a reload was not checked with a model turn.

## 6. Failure signals

- Login missing or expired: `session/new` → JSON-RPC `-32000 "Authentication required"` [obs]. The binary also says `Silent sign-in failed; session requests fail with auth_required until the client signs in.` [read].
- Worker death mid-turn (`--process-per-session`, SIGKILL of the worker while the MCP call was pending) [obs]:
  `{"id":4,"error":{"code":-32603,"message":"The Antigravity process serving this session exited unexpectedly"}}`; front log `front: worker 1 exited: signal: killed`. The pending MCP call was **not** cancelled on the server side. A later `session/load` in the same front started worker 2 and replayed the user message plus the tool call with status `failed`, with no assistant text. Without `--process-per-session` the host just loses the child (exit/EOF).
- Quota / rate limit: not observed. Changelog [read]: rate limits with a retry delay up to 4 min are retried silently ("retries are now silent ... the chat shows an error only when every retry fails"); "spend-cap, prepaid-balance, and weekly quota errors now stop the turn right away"; "a failed turn now reports its specific error, such as a model or quota error"; "Your AI credits balance is too low to continue." Given the observed error path above, expect these to arrive as message text plus `end_turn`, not as a structured error code. A bridge has to pattern-match text or re-read `/usage` (FINDINGS) to classify `QUOTA` / `RATE_LIMIT`.

## 7. What makes the suspended-tool-call bridge wrong or fragile here

1. **3-minute ceiling per DSH tool execution.** The suspended MCP call dies at 180 s regardless of progress notifications. DSH's own approval UI and long tools (builds, tests) easily exceed that. Afterwards the native turn has already continued with "timed out", and the eventual DSH result has nowhere to go. The only knobs seen are `timeoutSeconds` in `mcp_config.json` (global per agy config/HOME) or in a custom agent, both untested, and the custom-agent route does not expose MCP tools at all.
2. **Serialised tool calls.** agy releases one call at a time, so DSH would see one tool call per stream. N parallel calls cost N DSH round trips, and DSH's own parallelism is lost. The bridge also cannot know that more calls are coming until it answers the first.
3. **Built-ins stay and the system prompt can't be replaced** with the default agent. The model can pick `run_command`, `read_file`, browser, subagents, etc. instead of DSH tools; the bridge must deny them (an extra model round trip each), and read-only built-ins may not ask at all. DSH's system prompt can only be appended to agy's ~10 k-token prompt, paid on every model call (cached reads help: T6 `cachedReadTokens 16944`).
4. **Two divergent histories.** DSH's stateless history and agy's persisted conversation drift: compaction, fork, edit and model switch in DSH cannot be applied to agy (no import), and agy may compact on its own (`/compact`, context 1 048 576).
5. **Name and schema mangling.** Tools appear as `mcp_<server>_<tool>` with an injected `toolSummary` parameter; schema validation is agy's (changelog: invented parameters are rejected). The bridge must map names back and drop `toolSummary`.
6. **Errors as prose.** Executor, quota and model errors arrive as `agent_message_chunk` text with `stopReason:"end_turn"`; a silent fallback to the default agent appears only in agy's log.
7. **Shared MCP connections.** Within one process, sessions with identical server configs share the connection. Routing must use `_meta["antigravity.google/conversation_id"]` or per-session URLs.
8. **Extra hidden work per tool call**: a safety monitor (`sir_flash_lite`) judges each call [log], and the turn can stay open while agy's own background tasks or subagents run [read].

Simpler official mechanisms: none found that gives client-executed tools without these limits. ACP's own client-side hooks (`fs/read_text_file`, `fs/write_text_file`, `terminal/*`, advertised through `clientCapabilities`) were not tested: the probe advertised them as false and agy never sent them. `--ide-mcp-port` (help text: "host IDE tools MCP server") was not tested either. A no-tools mode is cheap and robust, though: a custom agent with `tools: []` and its own system prompt (650 input tokens, no built-ins). In that mode DSH tools would have to be described in the prompt and tool calls parsed from text, which the DSH seam does not sanction.

## Reproduce

```
node poc/bridge-agy.mjs handshake [--second-session] [--process-per-session] [--custom-agent --agent-tools]   # 0 turns
node poc/bridge-agy.mjs tool --custom-agent --agent-tools --hold 25 --text '...'                              # 1 turn
node poc/bridge-agy.mjs timeout --hold 330 [--progress 30]                                                    # 1 turn, ~3.5 min
node poc/bridge-agy.mjs parallel --hold 20 --stdio-delay 20                                                   # 1 turn
node poc/bridge-agy.mjs cancel --cancel-after 5 --no-stdio                                                    # 1 turn
node poc/bridge-agy.mjs kill --process-per-session --kill-worker --no-stdio                                   # 1 turn
node poc/bridge-agy.mjs load --session <id> --cwd <old work dir> --model none [--resume]                      # 0 turns
node poc/bridge-agy.mjs noauth --home <empty dir> --no-stdio                                                  # 0 turns
```
(`PATH` must include `~/.local/bin`; outputs go to the scratchpad, never into this repository.)
