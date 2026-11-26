# Codex app-server: "suspended tool call" bridge probe

Date 2026-11-26. `codex` 0.172.0 (`codex app-server`, stdio), ChatGPT Plus account already logged in (`~/.codex`).
Probe: `poc/bridge-codex.mjs` (dry mode `--dry` makes no model calls). Model `gpt-6-luna`, effort `low`: the "fast and
affordable" model in `model/list`, and its lowest listed effort. FINDINGS.md already covers account, quota and model-list
reads. They are not repeated here.

**Cost:** 9 `turn/start` calls (s1–s9), about 19 model samplings. Weekly window 89% before and 89% after; 5-hour window
0% before and after (`account/rateLimits/read`). Both persisted probe threads were removed with `thread/delete`
(`thread/deleted` notifications seen).
**Safety:** each run used a new empty cwd under the scratchpad, `sandbox: read-only`, `approvalPolicy: untrusted`, and
shell/web/apps/plugins disabled. Every approval or elicitation request would have been declined, but none arrived: all
9 server requests were `item/tool/call`. No token or credential file was read.

Labels: **[O]** observed live · **[S]** read in the generated schema/TS bindings
(`generate-json-schema --experimental`, `generate-ts`) · **[C]** checked without a model call, with
`codex app-server --strict-config --print-startup-config -c …` (rejects unknown keys) or
`codex debug prompt-input` (renders the model-visible prompt offline).

## Capability table

| # | Capability | Result | |
|---|---|---|---|
| 1 | Host supplies own tools per session | `thread/start.dynamicTools` (name, description, JSON-Schema `inputSchema`, optional namespace). This is an **experimental** field: it needs `initialize.capabilities.experimentalApi: true` | O |
| 1 | Call reaches host with args + id | Server request `item/tool/call {threadId, turnId, callId, namespace, tool, arguments}`. The client answers on the same pipe | O |
| 1 | Keep call pending for minutes, turn continues | **Yes.** A 130 s hold with direct function tools needed no extra sampling. A 70 s hold in the default *code mode* worked, but cost 2 extra `wait` samplings | O |
| 1 | Timeout on dynamic calls | None hit at 130 s. No config key or timeout message found | O, partial |
| 1 | Two calls requested together | Code mode: the model wrote `Promise.all` and both `item/tool/call` arrived in the same millisecond. Direct mode: luna made the calls one after the other | O |
| 1 | Result / error flag | Answer `{contentItems:[{type:'inputText',text}], success}`. **The model sees only the text.** `success:false` changes only the host-side item status (`failed`) | O |
| 2 | Remove built-in tools | Mostly. Shell, web, apps, plugins, image, browser and so on can be turned off with `-c features.*`. These remain: `exec`/`wait` (code mode), `request_user_input[_async]`, the `collaboration` (sub-agent) namespace, and a skills text block. Direct mode also keeps `apply_patch`, the MCP-resource readers, `clock.curr_time` and `tool_search` | C, O |
| 2 | Replace the system prompt | **Yes, the base prompt:** `baseInstructions` replaces Codex's 17.8k-char base prompt. `developerInstructions` adds a separate developer message. The other injected blocks stay | C, O |
| 3 | Streaming | Text: `item/agentMessage/delta`. Tool-call arguments arrive **whole**, not incremental. Usage per sampling: `thread/tokenUsage/updated`. No reasoning was produced at luna/low | O |
| 4 | Follow-up / steer / cancel | `turn/start` again on the same thread. `turn/steer` joins the **running** turn. `turn/interrupt` fails the pending call at once and the late answer is silently dropped | O |
| 4 | Several sessions in one process | Yes: `thread/loaded/list` returned 2 threads | O |
| 5 | Seed history from a transcript | **Yes:** `thread/inject_items` (stable) appends raw Responses items, including `function_call` and `function_call_output`. The model recalled them exactly | O |
| 5 | Resume after process restart | `thread/resume {threadId}` in a new process kept the history **and** the dynamic tools | O |
| 6 | Process killed mid-call | After resume, the turn is persisted as `interrupted`, holding only the user message | O |
| 6 | Quota / auth failure signals | `error` notification and `turn/completed` with `turn.error.codexErrorInfo` (`usageLimitExceeded`, `rateLimitExceeded`, `unauthorized`, …) | S |

## 1. External tools

**Declaration [O]:** `thread/start` was accepted with
`dynamicTools: [{type:'namespace', name:'dsh', description, tools:[{type:'function', name:'slow_echo', description, inputSchema:{…}}, …]}]`.
Plain `{type:'function', …}` entries without a namespace are also allowed [S].
The resumed thread still had them: `thread/resume` takes no tool list, and the model called `dsh.clock_now` after a process restart.

**What the model sees depends on the catalog's `tool_mode` [O, C]:** every model in the catalog (`codex debug models`) has
`tool_mode: "code_mode_only"`. In that mode, host tools are **nested inside a JavaScript tool `exec`**, whose description
declares `tools.dsh__slow_echo(args: { text: string; }): Promise<unknown>`. The model then writes a program:
```
custom_tool_call exec: const a = tools.dsh__slow_echo({text:"a"}); const b = tools.dsh__slow_echo({text:"b"});
                       const results = await Promise.all([a,b]); text(JSON.stringify(results));
```
Each nested call arrives as its own `item/tool/call` with `callId: "exec-<uuid>"`, an id the model never sees. The model
gets the script's output back: `"Script completed\nWall time 25.0 seconds\nOutput:\n" + '["echo: a","echo: b"]'`.
With a local `model_catalog_json` (an official config key) whose entry has `tool_mode: null` and
`multi_agent_version: null`, the same tools become plain functions (`dsh.slow_echo`). In that case `callId` is the
model's own `call_…` id and the model sees exactly the host's text as `function_call_output` (s6, s9).

**Holding the call [O]:**
- **s1** (code mode, 25 s hold): the turn finished normally after 2 samplings.
- **s6** (direct mode, 130 s hold): no event at all between `item/tool/call` at 146.8 s and the answer at 276.8 s. Then `item/completed dynamicToolCall {status:"completed", durationMs:130008}` and the turn continued.
- **s2** (code mode, 70 s hold): the `exec` cell **yields**. Its description says "`yield_time_ms` … Defaults to 30000 ms", and `wait` "Defaults to 10000 ms". The model then has to call `wait`, and every yield costs one more model sampling:
```
30.3 item/tool/call slow_echo {text:"c"}      35.3 turn/steer → exec output "Script running with cell ID 2"
39.5 function_call wait {"cell_id":"2","yield_time_ms":30000}   (sampling)
70.5 wait output "Script running with cell ID 2 / Wall time 31.0 seconds"
72.3 function_call wait {...30000}            (sampling)
100.3 host answers → wait output "Script completed … echo: c" → final "echo: c PINEAPPLE"
```
The config key `features.code_mode.default_exec_yield_time_ms` is accepted [C] but was not tried live. The model can
still set its own `yield_time_ms` per call (in the pragma or the `wait` argument).

**Parallel [O]:** two calls inside `Promise.all` arrived as two server requests at the same instant (3.1 s), both
`item/started dynamicToolCall` first. In direct mode, luna called `slow_echo`, waited for it, and only then called
`mcp_wait`, even though the prompt said "in parallel". Its catalog entry says `supports_parallel_tool_calls: true`,
but this run did not show two direct calls from one sampling.

**Result and error [O]:** the answer is `DynamicToolCallResponse {contentItems: [{type:'inputText'|'inputImage'|'inputAudio', …}], success}`.
With `success:false, text:"boom: disk full"`, code mode returned `"Script completed … boom: disk full"` (the JS promise
resolved, nothing was thrown). Direct mode returned `function_call_output "boom: disk full"`. Both times the model
answered "boom: disk full". **The flag is not visible to the model**, so a bridge must put the error into the text.

**MCP alternative [O, C]:** a stdio MCP server can be supplied per process with
`-c mcp_servers.probe.command="node" -c mcp_servers.probe.args=[…]`. It reported `mcpServer/startupStatus/updated starting→ready`.
Its tools are **deferred**: the model first called `tool_search` (one extra sampling) and only then called `mcp_wait`.
No key to stop the deferral was found (`defer_loading`, `always_load` and similar were rejected). A 75 s hold completed
(`mcpToolCall durationMs 75014`), so the default timeout is above 75 s. `tool_timeout_sec`, `startup_timeout_sec`,
`enabled_tools` and `default_tools_approval_mode` are accepted [C]. Dynamic tools travel on the same pipe, are
listed up front and need no extra process, so MCP has no advantage for the bridge.

## 2. Built-in tools and the system prompt

The probe used the process-level `-c` overrides from `BASE_FLAGS` in `bridge-codex.mjs`, all accepted by
`--strict-config`. They turn off `shell_tool`, `unified_exec`, `apps`, `plugins`, `multi_agent`, `sleep_tool`,
`view_image`, `image_generation`, `computer_use`, `browser_use`, `in_app_browser`, `goals`, `tool_suggest`,
`skill_search`, `hooks`, `default_mode_request_user_input` and `multi_agent_v2.enabled`. They also set
`web_search="disabled"`, `include_permissions_instructions=false`, `include_environment_context=false`,
`include_collaboration_mode_instructions=false`, `include_apps_instructions=false`, `project_doc_max_bytes=0`, and
`features.code_mode.excluded_tool_namespaces=["functions","clock","collaboration"]`. The exclusion emptied the `exec`
nest of `apply_patch`, the MCP-resource readers and `clock__curr_time`.

What the model still saw in code mode (raw `additional_tools` item, s5) [O]:
- tools: `functions:{exec (nests only dsh__clock_now, dsh__slow_echo), wait, request_user_input, request_user_input_async}`
  and `collaboration:{followup_task, interrupt_agent, list_agents, send_message, spawn_agent, wait_agent}`. The
  collaboration tools survive `multi_agent_v2.enabled=false` because the catalog says `multi_agent_version: "v2"`.
- developer messages: the custom base prompt, `<skills_instructions>` (2120 chars), `<multi_agent_role>` (2400) and
  `<multi_agent_mode>` (271, which says "Do not spawn sub-agents unless … explicitly ask").

`request_user_input` reaches the client as the server request `item/tool/requestUserInput`, which the host can answer
or refuse. The probe never received one. Input per sampling was about 4.5k tokens in code mode (s1: `in=4524`) and
about 1.5–2.2k with direct tools (s9: `in=1451`).
**System prompt [O, C]:** `thread/start.baseInstructions` (or the config key `model_instructions_file`) **replaces** the
base prompt; `debug prompt-input` rendered `MSG developer 29 'BASE-X: you are a test model.'` in place of the
17,793-char Codex prompt. `developerInstructions` (config `developer_instructions`) is added as one more developer
message. Both exist on `thread/resume` and `thread/fork` [S]. They are per thread, not per turn, so DSH's system
message cannot change per request without a resume.

## 3. Streaming: event sequence of one tool-using turn (s9, direct mode) [O]

```
req turn/start {threadId,input:[{type:text,…}],model,effort:"low",summary:"concise"} → res {turn:{id,status:"inProgress"}}
ntf turn/started · item/started userMessage · item/completed userMessage
ntf item/started   dynamicToolCall {id:"call_c102…", namespace:"dsh", tool:"slow_echo", arguments:{text:"g"}, status:"inProgress"}
sreq item/tool/call {callId:"call_c102…", namespace:"dsh", tool:"slow_echo", arguments:{text:"g"}}
ntf thread/tokenUsage/updated {last:{inputTokens,cachedInputTokens,outputTokens,reasoningOutputTokens,…}, total, modelContextWindow:258400}
sres {contentItems:[{type:"inputText",text:"boom: disk full"}], success:false}
ntf item/completed dynamicToolCall {status:"failed", contentItems, success:false, durationMs}
ntf account/rateLimits/updated {primary, secondary, rateLimitReachedType, …}   (after every sampling)
ntf item/started agentMessage {text:"", phase:"final_answer"} · item/agentMessage/delta ×N · item/completed agentMessage {text}
ntf thread/tokenUsage/updated · thread/status/changed {idle} · turn/completed {turn:{status:"completed", error:null}}
```
- **Tool-call arguments** come whole in `item/started` and `item/tool/call`. No argument-delta event was seen.
- **The code-mode `exec` program** is not a ThreadItem. `thread/read` lists only `userMessage`, `dynamicToolCall` and
  `agentMessage`. The program itself appears only in the experimental `rawResponseItem/completed` events
  (`thread/start.experimentalRawEvents: true`), together with `rawResponse/completed {usage}` once per sampling.
- **Reasoning:** none observed (`reasoningOutputTokens: 0` at luna/low). The schema has `item/reasoning/summaryTextDelta`,
  `item/reasoning/textDelta`, `item/reasoning/summaryPartAdded` and a `reasoning` ThreadItem [S].
- **Model actually used:** the `thread/start`/`thread/resume` response carries `model:"gpt-6-luna"`; a
  `model/rerouted {fromModel,toModel,reason}` notification exists [S]. The text deltas were tiny tokens (`'echo'`, `':'`, `' a'`).

## 4. Session lifecycle

- **Start:** `thread/start {model, cwd, sandbox, approvalPolicy, baseInstructions, dynamicTools, ephemeral}`.
  Effort goes per turn (`turn/start.effort`; the raw stream shows `configuration_update {reasoning:{effort:"low"}}`).
  `ephemeral:true` threads cannot be read with `includeTurns` ("ephemeral threads do not support includeTurns") [O].
- **Follow-up:** another `turn/start`. The prompt cache was warm inside the thread (s2: `in=4642 cached=4352`) [O].
- **Message during a running turn [O, s2]:** `turn/steer {threadId, expectedTurnId, input}` returned `{turnId}` of
  the **same** turn. The text was inserted as a user message at the next sampling boundary, and in code mode it
  **forced the running `exec` cell to yield at once** (5.0 s). The turn ended "echo: c PINEAPPLE": the steer joined
  the turn, it was not queued. The `turn/start` docs say a `turn/start` on an active turn also steers [S]. A separate
  experimental queue exists: `thread/queue/add|list|start…` [S].
- **Cancel [O, s3]:** `turn/interrupt` 10 s into a pending call. At the same instant: `item/completed dynamicToolCall
  {status:"failed", success:false}`, exec output `"aborted by user after 10.0s"`, a developer message
  `<turn_aborted>The previous turn was interrupted on purpose…` added to history, `turn/completed {status:"interrupted"}`,
  and on stderr `ERROR codex_core::tools::router error=dynamic tool call was cancelled before receiving a response`.
  **No `serverRequest/resolved` was sent.** Our answer 15 s later got no reply and no error.
- **Between turns [O]:** one native process (`codex-linux-x64` binary), 91–100 MB RSS, with no child processes in code
  mode (the JS isolate runs in-process). A stdio MCP server is a child process (54 MB for the node probe). Threads stay
  loaded (`thread/loaded/list`); `thread/unsubscribe`, `thread/closed` and `thread_unload_delay_secs` exist [S].
- **Close:** ending stdin made the process exit with code 0 [O].
- **Several sessions in one process [O]:** one process ran a resumed thread and a new one; `thread/loaded/list` returned both ids.
- **Account binding:** one process uses one `CODEX_HOME` (FINDINGS.md). `initialize` echoes `codexHome`. The schema
  also has `accountSession/list|switch {sessionId, accountId}` [S], which looks process-wide, so separate processes
  per account remain the safe choice.

## 5. Seeding history and resuming

**Inject [O, s5]:** on a new ephemeral thread, `thread/inject_items {threadId, items}` with:
```
{type:"message",role:"user",content:[{type:"input_text",text:"Remember this: my code word is ZEBRA-42."}]}
{type:"message",role:"assistant",content:[{type:"output_text",text:"Noted, your code word is ZEBRA-42."}]}
{type:"function_call",name:"slow_echo",namespace:"dsh",arguments:"{\"text\":\"kiwi\"}",call_id:"call_seed_1"}
{type:"function_call_output",call_id:"call_seed_1",output:"echo: kiwi"}
{type:"message",role:"assistant",content:[{type:"output_text",text:"slow_echo returned: echo: kiwi"}]}
```
- It returned `{}` with no model call. The raw stream echoed the whole model-visible context, with the injected items
  right after the tool list and developer messages. This is also a zero-cost way to inspect the tool list.
- Next turn: "Your code word is ZEBRA-42; slow_echo returned "echo: kiwi"." (one sampling, `in=4599 cached=0`).
- This worked in code mode, so `function_call` items that name a host tool are accepted even when the model itself
  only has `exec`.
- Seeded items do not show up as ThreadItems (`thread/items/list`: "not supported yet").
- **Cost:** the injection is free. The first turn pays for the whole seeded transcript uncached (a new thread had
  `cached=0` in s5 and s6).

**Other mechanisms:**
- `thread/resume.history` exists but is marked "[UNSTABLE] FOR CODEX CLOUD - DO NOT USE" [S]; not used.
- `thread/fork {lastTurnId}` and `thread/revert {beforeTurnId}` (replace durable history with a prefix) are stable [S].
  A fork with `ephemeral:true` was refused: "ephemeral paginated thread/fork requires `excludeTurns: true`" [O]; it was not retried.
- `turn/start.toolOutput {name, namespace, output, retain}` exists in the stable schema, but its meaning is
  undocumented and it was not tested [S].

**Resume after restart [O, s4]:** a new process, `thread/resume {threadId, excludeTurns:true}`, then "list every text
you passed to slow_echo" → "a, b, c, d". That includes the interrupted 'd', and `dsh.clock_now` was callable.
**[O, s8]** After `SIGKILL` during a pending call, the next process could resume; `thread/read` showed that turn as
`status:"interrupted"` with only `userMessage` (the in-flight `dynamicToolCall` was not persisted).

## 6. Failure signals

- **Quota / rate limit / auth [S]:** `error` notification `{error: TurnError{message, codexErrorInfo, additionalDetails}, willRetry, threadId, turnId}`.
  The final state is `turn/completed {turn:{status:"failed", error}}`. `codexErrorInfo` includes `usageLimitExceeded`,
  `rateLimitExceeded`, `unauthorized`, `serverOverloaded`, `contextWindowExceeded`, `modelNotFound`, `badRequest`,
  `internalServerError`, `httpConnectionFailed{httpStatusCode}`, `responseStreamDisconnected{…}`,
  `responseTooManyFailedAttempts{…}` and `activeTurnNotSteerable{turnKind}`.
- **Quota detail:** `account/rateLimits/updated` follows every sampling [O, 11 times in run 1], and
  `rateLimitReachedType` is set when a limit is hit [S]. Login state: `account/updated {authMode, planType}` [O];
  `account/read.requiresOpenaiAuth` (FINDINGS.md).
- **Process death [O]:** the client sees stdout end and `exit` (SIGKILL in s8). A pending `item/tool/call` simply goes
  away. On the next start the turn is `interrupted`, and the thread can be resumed and continued.
- Not observed: a real quota or auth failure (deliberately not provoked).

## 7. Risks for the "suspended tool call" bridge, and simpler mechanisms

The mechanism itself is official and works: a dynamic tool call is a JSON-RPC request the host answers whenever it
likes. A 130 s hold, steering during the hold, interrupt, resume and seeding were all observed. The risks:

1. **Code mode is the shipped default for every model.** DSH would see `exec-<uuid>` calls from a JS program it cannot
   represent. The model gets the script's output, not DSH's tool result, and may reshape it. Calls made one after
   another inside one script only arrive after the previous answer, so one native sampling becomes several DSH steps.
   Holds longer than the `exec` and `wait` yield times cost extra samplings (2 extra for 70 s), and the model may decide
   to stop the cell. A DSH approval prompt left open for minutes makes this worse. Raising the yield time with
   `features.code_mode.default_exec_yield_time_ms` [C] reduces the problem but does not remove it.
2. **Direct function tools need a locally edited `model_catalog_json`.** That is an official config key, but the copy
   goes stale when OpenAI changes the catalog, and the vendor may not support the combination. A binary string reads
   "Code Mode is enabled in configuration, but model … does not advertise Code Mode support. This may degrade …".
   With it, the bridge behaves like DSH's model (s6: a 130 s hold at no extra cost).
3. **Experimental surface:** `dynamicTools` and `experimentalRawEvents` exist only with `experimentalApi`, so they may
   change between codex versions. `inject_items`, `steer`, `interrupt`, `resume`, `fork` and `revert` are stable.
4. **Error flag lost:** `success:false` is invisible to the model; the error must be spelled out in `inputText`.
5. **Two histories diverge.** The native thread holds `exec` programs, `wait` calls, `<turn_aborted>` notes and its
   own system blocks; DSH holds the tool results. Any DSH `stream()` call that is not "the previous request plus the
   results of the pending calls" breaks continuity: a retry after an error, compaction, an edit, a fork, or a model
   switch. The bridge must then interrupt and rebuild the thread with `inject_items` (free, but the next turn pays the
   uncached transcript). A DSH retry must not start a second native turn.
6. **Steering forces an `exec` yield** (an extra sampling). After interrupt, late answers vanish silently, so the
   bridge must drop its pending map itself; there is no `serverRequest/resolved`.
7. **Leftover native surface:** the collaboration (sub-agent) tools, `request_user_input` and the skills text cannot be
   removed by config on these models. Sub-agents would run their own turns on the same quota.
8. **Pending calls do not survive a crash:** after an app-server crash the in-flight call is gone. DSH must show an
   aborted step, and the bridge resumes the thread (history is kept).

**Simpler or official alternatives found:**
- No fully stateless entry point exists.
- **Reseed per call:** a new ephemeral thread, `inject_items` with DSH's full history, `turn/start`, and `turn/interrupt`
  as soon as the first `item/tool/call` arrives. This avoids pending calls entirely. Costs: no prompt cache (`cached=0`
  on new threads), and every DSH step pays the full input. Untested: whether `turn/start` accepts an empty input for a
  continuation after tool results, and what `turn/start.toolOutput` does.
- For seeding, `thread/inject_items` is the faithful mechanism: roles, function calls and outputs are kept verbatim.
