<!-- 两名独立评审对 model-bridge.md 的挑错意见（2026-11-26）。原文照录；提案本身还没有按这些意见改。 -->

# 模型桥设计提案：两份挑错意见

## 视角：seam

Not approvable as written. Checked against the DSH 0.2.3-alpha.2 source, the bridge's failure analysis looks at the wrong cases.

**What it handles correctly:**
- **Auxiliary calls.** Every DSH auxiliary caller sets `purpose` (summarizer.ts:157-158, session-title-llm:269-270, timeline summary.ts:41, auto-review:689). The translator sends neither `purpose` nor `sessionId`. So routing by `purpose`/`sessionId` keeps them off the native session.
- **Overlapping steps.** These don't happen on the main path. The loop is serial, and adapterStream awaits the adapter's `return()` before the step continues (index.ts:1133-1137).
- **Parallel tool results.** They are reconciled regardless of order.
- **Error results.** `isError` is mapped.
- **Stop while suspended.** The proposal's guess is correct. ToolCallRecovery writes an `isError` result for every unanswered call (agent.ts:370-377, repair.ts:157-193).

**What it handles wrongly:**
- **DSH restart.** The proposal treats it as a C-resume case. It never is: DSH closes the turn itself, and the next request always carries a new user message.
- **System prompt changes.** DSH appends `role:'system'` deltas in the middle of the history, between tool steps. It does not change a header.
- **Model or effort switch inside a turn.** On Codex this is not "no special handling": the old model keeps sampling while DSH logs the new one.
- **D8.** DSH does retry these routes, through compaction-basic and image-offload, whatever the retry policy says.

**What it does not mention:**
- Pressure pruning and compaction run before every step, including in the middle of a turn. That rewrites the prefix while the native call is suspended, and the request ends in tool results. This is the C-resume case the proposal cannot handle, and in long tool loops it is the normal case, not a rare one.
- compaction-basic needs `context.contextWindow`. If `resolveModel` leaves it out, every switch to a bridge model in the middle of a session fails with `MODEL_SWITCH_COMPACTION_FAILED`.
- The common round trip (Claude → another model → Claude, including while a call is suspended) falls in a reconcile branch with no defined plan.
- An abort that lands at the `finish` chunk leaves a native call pending that DSH has no record of.
- Forks can be cut inside an open turn, and the fork subagent (shipped in the base bundle) forks a parent that is suspended.
- The auxiliary callers' `system`, `temperature: 0` and `tools` fields conflict with the one-shot design. Rejecting `temperature` denies every tool call under auto-review.
- agy reports usage once per native turn. That inflates DSH's context-pressure reading.
- `session/disposed` exists and can be used to reclaim processes.

V1 (C-resume) has to be settled before phase 1 starts. Otherwise the owner has to accept, up front, an explicit exception to D2 for the rest of a turn.

### 1. DSH prunes and compacts automatically before every step, including step N+1 of a turn whose native call is suspended. That rewrites the history prefix, and the resulting request ends in tool results with no new user message. This is exactly the C-resume case the proposal can only answer with SUBSCRIPTION_BRIDGE_RESYNC. The proposal only considers idle /compact, yet claims phase 1 'supports repair after compaction'. Reporting a smaller contextWindow (§3.0) makes the trigger earlier. If V1 fails, every long tool loop that crosses DSH's threshold dies, and long tool loops are the main use case of a tool model.（blocks-the-design）

- **where**：§1.2 item 4 / §2.5 rule 4 / §4.1 rows C,G / §4.2 / §7 phase 1 scope and scenario 7 / D2

- **problem**：DSH prunes and compacts automatically before every step, including step N+1 of a turn whose native call is suspended. That rewrites the history prefix, and the resulting request ends in tool results with no new user message. This is exactly the C-resume case the proposal can only answer with SUBSCRIPTION_BRIDGE_RESYNC. The proposal only considers idle /compact, yet claims phase 1 'supports repair after compaction'. Reporting a smaller contextWindow (§3.0) makes the trigger earlier. If V1 fails, every long tool loop that crosses DSH's threshold dies, and long tool loops are the main use case of a tool model.

- **evidence**：- compaction-basic/src/index.ts:172-190 registers `agent/pre-step` pressure compaction. preStep runs for every step of a turn (agent.ts:340-343).
- compactPressure first calls `toolResultPruner.pruneSession` (index.ts:364-368). The pruner rewrites every over-budget tool/result in place under the same MessageId: `{...original, content}` with surfaceOp replace (compaction-tool-result-pruner/src/index.ts:150-170). If that relieves enough pressure, no summary runs at all.
- A summary replaces the head with a new user message (seam doc §9).

Scenario (Claude):
1. Step 1 ends with tool_use X, so the session is suspended on {X}.
2. The tool returns 300 KB.
3. Pre-step of step 2 prunes an earlier result t0 (same id, new hash).
4. Request 2 = [sys, u1, a0, t0', a1, t1]. The ledger mismatches at t0, so rule 4 applies with k' = u1. The replayed tail ends with t1 and has no user message, so it 'needs C-resume → error'.

With a summary instead, k' = 0, so the plan is a rebuild that ends the same way. The only incidental rescue: if the summary shadowed the old runtime-context snapshot, step() re-admits a `<\system-reminder>` user message (runtime-context.ts:70-90, agent.ts:465-467). That is unreliable, and it never happens on the prune-only path.

Scenario 7 (/compact) runs through runMaintenance, which requires an idle agent (agent.ts:201-202), so it cannot exercise this.

- **suggestion**：- Add mid-turn pressure prune/compaction, overflow retry (see the D8 item), plugin fiber restart and a native crash during a tool call to the C-resume trigger list.
- Make V1 a step-0 gate rather than an open question, with the fallback decided now by the owner. Options: (a) while suspended, deliver the results to the live native turn and defer the repair to the next user boundary. This is a bounded, documented exception to D2, announced by a bridge note. (b) Accept the RESYNC error on every mid-turn compaction.
- Add a real-account scenario: auto prune and compaction in the middle of a tool loop.
- Listen to `session/event` compaction/prune events so the bridge knows why the prefix changed instead of inferring it from hashes.

### 2. DSH never edits the leading system message when the prompt changes. It appends `role:'system'` delta messages into the middle of the history at step boundaries, including between two tool steps of one turn. That leaves two outcomes, both bad:
- If the bridge only compares the head, these instructions are dropped, so what the model sees is no longer what DSH logged.
- If it concatenates them into the head, every section change restarts the Claude process (or resumes/rebuilds the Codex thread) in the middle of a turn. That kills the pending call and needs C-resume.

Rule 3 has no slot for a system message in R. Tool-set changes between steps hit the same restart path.（must-change）

- **where**：§2.5 rules 1-3 (system compared separately; M = non-system messages) / §3.1 'DSH 的 system 变了：关进程 resume' / §3.2 thread/resume baseInstructions / §3.3 rebuild / §4.1 F

- **problem**：DSH never edits the leading system message when the prompt changes. It appends `role:'system'` delta messages into the middle of the history at step boundaries, including between two tool steps of one turn. That leaves two outcomes, both bad:
- If the bridge only compares the head, these instructions are dropped, so what the model sees is no longer what DSH logged.
- If it concatenates them into the head, every section change restarts the Claude process (or resumes/rebuilds the Codex thread) in the middle of a turn. That kills the pending call and needs C-resume.

Rule 3 has no slot for a system message in R. Tool-set changes between steps hit the same restart path.

- **evidence**：- admission.ts:95-142 returns `{kind:'append'}` with a new system message carrying deltas ('The following replaces the earlier instructions from X').
- agent.ts:450-452 appends system updates on the first attempt of every step.
- docs/subsystems/llm-streaming.md:819: section changes 'append system messages without deleting earlier instructions'. When no in-history mode is declared, 'the adapter represents these updates through its supported prompt or reminder format'.
- Tools are resolved per step (agent.ts:295), and a header change is logged per step (agent.ts:673-695).

Concrete case, plan mode:
- The user runs /plan while a tool awaits approval. The selection applies 'at the next accepted in-turn pre-step' (plan-mode/src/index.ts:10-12).
- That changes the plan:policy and plan:status sections (index.ts:195-221) and admits exit_plan_mode from that step on (index.ts:15-18).
- Request 2 = [..., a1, t1, system(delta), user(narration)], with a changed tool list.
- Under §3.1 the bridge would 'close the process and resume with new options', which loses the pending MCP call.

About 30 packages register prompt sections (`systemPrompt.section(` across packages/*/*/src).

- **suggestion**：- Use only the leading system message(s) as the custom prompt.
- Represent every later `role:'system'` message, in order, as a user-role `<\system-reminder>` item, as pi-ai does (llm-streaming.md:821). It then lands in R and is delivered via priority:'next' / turn/steer without a restart. Extend rule 3 to accept system items in R.
- Tools on Claude: make V4's `tools/list_changed` a gate and use it instead of restarting.
- Tools on Codex: state that any tool change in the middle of a turn forces C-resume.
- Answer V7's 'how often do system and tools change' from the section registrations now.

### 3. compaction-basic is on by default and shipped in the base and web bundles. It requires `context` from resolveModelInfo for both its pressure check and its model-switch check. If resolveModel leaves it out, every switch to a bridge model in the middle of a session is refused, and pressure compaction is silently disabled on that route.（must-change）

- **where**：§3.0 resolveModel ('不知道窗口就不填，不猜')

- **problem**：compaction-basic is on by default and shipped in the base and web bundles. It requires `context` from resolveModelInfo for both its pressure check and its model-switch check. If resolveModel leaves it out, every switch to a bridge model in the middle of a session is refused, and pressure compaction is silently disabled on that route.

- **evidence**：- compaction-basic/src/index.ts:198-216: on any provider/model change, the `agent/request` listener calls compactPressure(..., requireBelowThreshold=true) and wraps any error as LlmError 'MODEL_SWITCH_COMPACTION_FAILED' ('Cannot switch to …').
- compactPressure throws TargetPressureConfigError when `info.context === undefined` (index.ts:345-354), before it checks any threshold.
- `auto` defaults to true (config.ts:108). The plugin ships in packages/bundle/base/cordis.patch.yml:366 and web-app/cordis.patch.yml:613.

Scenario: a session runs on deepseek. Before any bridge call since startup (so no window has been 'reported'), the user selects Claude（订阅）/sonnet. The next step throws and the switch fails. The pre-step path only warns once (index.ts:180-186), so the route never compacts proactively and overflow is left to native prompt_too_long.

- **suggestion**：- Always return `context.contextWindow` from a static, conservative per-model table built from vendor-documented values, minus the native-overhead margin.
- Refine the value from native reports later.
- Add an integration test: with compaction-basic loaded, switch from a DeepSeek route to each bridge model.

### 4. The most common model round trip lands in a reconcile branch with no plan. If the prefix matches fully but R contains assistant messages, rule 3 calls it a mismatch, while rules 4-5 only define plans for 'prefix fails at item k'. When the session is `suspended`, no rule interrupts the pending native call before truncating or rebuilding.（must-change）

- **where**：§2.5 rules 3-5 / §2.4 per-route keys / §4.1 row D

- **problem**：The most common model round trip lands in a reconcile branch with no plan. If the prefix matches fully but R contains assistant messages, rule 3 calls it a mismatch, while rules 4-5 only define plans for 'prefix fails at item k'. When the session is `suspended`, no rule interrupts the pending native call before truncating or rebuilding.

- **evidence**：Selection is read per step (agent.ts:291), and a switch notice is appended at the next step (model-selection.ts:151-178).

Scenario:
1. Claude step 1 emits tool_use X; the session is suspended on {X}.
2. While approval is pending, the user switches to deepseek, which runs steps 2..n.
3. The user switches back to Claude.

The Claude request is [u1, a1(n1), t1, notice, a_ds, t_ds, …, u3, notice]. The ledger [u1, n1] matches in full (a1 claims n1), so R = [t1, notice, a_ds, …]. That is undefined by the rules. Meanwhile the CLI still holds the MCP call for X under the 60-minute hold timer. The same undefined branch is hit on an idle session (Claude → DeepSeek → Claude with no tools pending).

- **suggestion**：- Define this branch: when the prefix matches but R is not a valid continue or new-turn, set k = ledger length and apply rule 4.
- Before any non-continue plan on a `suspended` session, interrupt the pending calls and mark the session dirty at the placeholder. For Claude: interrupt, then reopen with resumeSessionAt. For Codex: turn/interrupt, then thread/revert.
- Add both cases to the table-driven reconcile tests.

### 5. DSH can change model or effort between two steps of one turn. On a continue plan, the next sampling runs inside the native turn that was started with the old model, while DSH records the new model as the author of the output. The model also reads a notice claiming it is the new model.（must-change）

- **where**：§3.2 '模型和档位每回合在 turn/start 里给…会话中途换不需要任何特殊处理' / §3.1 setModel / §4.1 F

- **problem**：DSH can change model or effort between two steps of one turn. On a continue plan, the next sampling runs inside the native turn that was started with the old model, while DSH records the new model as the author of the output. The model also reads a notice claiming it is the new model.

- **evidence**：- agent.ts:291 reads the selection per step.
- model-selection.ts:151-178 appends '[model changed: … the session continues with Y]'.
- agent.ts:556-562 sets the assistant's `source.model = request.model`, regardless of what actually produced the output.
- Codex takes model and effort only in turn/start, and a continue answers `item/tool/call` inside the existing turn.
- Claude's setModel while an MCP call is pending is untested; V4 only tests setModel in general.
- Effort-only changes add no notice at all.

- **suggestion**：Treat a model or effort change on a suspended session as a header change that each driver must prove it can apply in the middle of a turn. If it cannot:
1. interrupt and revert or truncate to before that turn;
2. re-inject the assistant call plus the DSH results;
3. start a new native turn with the trailing notice as input. The notice is a user message, so no C-resume is needed.

Effort-only changes have no notice: defer them to the next user turn or list them as C-resume cases. Add to V4/V5: change the model while a call is pending, then read the next sampling's `message_start.model`.

### 6. D8's premise is false: DSH retries failed steps on these routes regardless of `providerRetryPolicy`. Mapping native overflow to CONTEXT_WINDOW_EXCEEDED makes DSH compact and retry the same step. On a continue step, that retry ends in tool results, which is another unlisted C-resume trigger.（should-change）

- **where**：D8 / §2.5 rule 7 / §3.0 providerRetryPolicy / §5.1 prompt_too_long and contextWindowExceeded mapping

- **problem**：D8's premise is false: DSH retries failed steps on these routes regardless of `providerRetryPolicy`. Mapping native overflow to CONTEXT_WINDOW_EXCEEDED makes DSH compact and retry the same step. On a continue step, that retry ends in tool results, which is another unlisted C-resume trigger.

- **evidence**：- compaction-basic/src/index.ts:228-272 returns `{kind:'retry'}` on CONTEXT_WINDOW_EXCEEDED after compacting, without consulting the retry policy.
- compaction-image-offload/src/index.ts:27-31 also returns retry.
- agent.ts:538-553 retries by continuing inside the same step and rebuilding the request.

Scenario: on step 2 (continue), the bridge delivers a 150k-token t1 to X. Claude ends with prompt_too_long, and the bridge throws CONTEXT_WINDOW_EXCEEDED. DSH compacts and retries with [sys, summary, …, a1, t1'], which leads to a rebuild that needs C-resume. Rule 7 is never reached, because the history changed.

- **suggestion**：- Correct D8: retries do happen, always with a changed history.
- List the continue-step overflow among the C-resume triggers.
- Add a test that drives prompt_too_long on a continue step through compaction-basic's retry.

### 7. A′ (DSH restart while a call is pending) is not a C-resume case. On resume, DSH closes the open turn itself, and the next request always carries a new user message. As written, the bridge would answer with 'send a message to continue' to a user who just sent one.

Conversely, the proposal does not say what happens to entries that were `streaming` at crash time. The native transcript can hold content after the last ledger entry that DSH never logged.（should-change）

- **where**：§1.2 item 4 / §4.1 rows A′ and H / §4.2 / §4.3 error text / D6, D10 / V7(1) / §2.4 restart handling

- **problem**：A′ (DSH restart while a call is pending) is not a C-resume case. On resume, DSH closes the open turn itself, and the next request always carries a new user message. As written, the bridge would answer with 'send a message to continue' to a user who just sent one.

Conversely, the proposal does not say what happens to entries that were `streaming` at crash time. The native transcript can hold content after the last ledger entry that DSH never logged.

- **evidence**：- agent-loop/src/index.ts:803-810 appends `interruptedTurnClosers` when a session resumes.
- repair.ts:53-97 and 157-193 produce one isError result per unanswered call ('The tool call was interrupted after it was recorded… Its outcome is unknown…'), then step/end and turn/end {interrupted}.
- A turn makes no model call without a new message (agent.ts:349-355).
- The same ToolCallRecovery runs when the user stops during tool execution (agent.ts:370-377). That already answers V7(1): every call gets an isError result.
- After a crash in the middle of a stream, no assistant message is logged, but Claude's store may hold the partial assistant output.

- **suggestion**：- Re-plan A′ as rewrite-then-new-turn.
  - Claude: replace the CLI's synthetic result and 'No response requested.' with DSH's closer text, then push the user message.
  - Codex: revert the interrupted turn, inject the call and DSH's closer result, then turn/start with the user message.
- Mark entries that were `streaming` as dirty at the end of the ledger.
- Keep C-resume only for H (hold reclaimed while DSH is still executing) and the mid-turn triggers above.
- Drop V7(1).

### 8. The one-shot design does not fit the real auxiliary callers:
- auto-review sends `temperature: 0`. The bridge's UNSUPPORTED_OPTION rule then denies every tool call under the Auto permission mode.
- Title, auto-review and translator put their instructions in `options.system`, which §2.6 never mentions.
- The compaction summarizer sends the conversation's tools and its tool-call history, but §2.6 opens a native session with no tools.
- auto-review runs once per tool call while the main session is suspended, multiplying CLI processes. The §6.1 caps don't say whether one-shot processes count.（should-change）

- **where**：§2.6 one-shot path / §3.0 '不支持的选项' / D14

- **problem**：The one-shot design does not fit the real auxiliary callers:
- auto-review sends `temperature: 0`. The bridge's UNSUPPORTED_OPTION rule then denies every tool call under the Auto permission mode.
- Title, auto-review and translator put their instructions in `options.system`, which §2.6 never mentions.
- The compaction summarizer sends the conversation's tools and its tool-call history, but §2.6 opens a native session with no tools.
- auto-review runs once per tool call while the main session is suspended, multiplying CLI processes. The §6.1 caps don't say whether one-shot processes count.

- **evidence**：- auto-review/src/index.ts:681-691 builds `{system: REVIEW_POLICY, temperature: 0, sessionId, purpose: 'auto-review'}` on the session's header route (index.ts:415-418). A failure becomes `failed()`, which denies the tool: 'Auto review of tool X failed; its body was not executed' (index.ts:722-728).
- session-title-llm/src/index.ts:265-272 sends `system: prepared.system`. The seam doc (line 57) says `system` is used only by one-shot callers.
- summarizer.ts:143-160 sends `tools` plus the full history with tool calls, and `maxTokens`.
- 〔推断〕 The Anthropic API rejects tool_use/tool_result blocks when no tools are defined.
- auto-review fires once per call, up to maxParallelToolCalls = 10 (agent-loop constants.ts:6). That can mean 10 one-shot CLIs of about 210 MB each, on top of the suspended main session.

- **suggestion**：- For requests with a `purpose`, ignore `temperature`/`stop` and state this in `describe`. Do not throw UNSUPPORTED_OPTION.
- Specify that the one-shot prompt is `options.system` plus the leading system messages.
- For compaction, either give the one-shot the same tool list served by an MCP server that refuses every call, or flatten the tool history to text. Verify this on Claude.
- Count one-shot processes in the process caps, or keep one warm tool-less process per account.

### 9. DSH uses the latest successful call's usage as its context-pressure baseline. agy reports usage once per native turn, on the last DSH step. If that number is cumulative across the turn's samplings, it inflates DSH's pressure reading. That triggers spurious compaction, and on agy every compaction means a text rebuild. Claude's `result` usage has the same risk.（should-change）

- **where**：§2.3 agy usage / §3.3 usage / §3.1 'result success → usage（还没发过的话）'

- **problem**：DSH uses the latest successful call's usage as its context-pressure baseline. agy reports usage once per native turn, on the last DSH step. If that number is cumulative across the turn's samplings, it inflates DSH's pressure reading. That triggers spurious compaction, and on agy every compaction means a text rebuild. Claude's `result` usage has the same risk.

- **evidence**：token-meter/src/index.ts:160-175: if the latest call's usage (input + cacheRead + cacheWrite + output) is at least the estimate, it becomes the baseline. compaction-basic compares `measure().totalTokens` against the threshold (index.ts:343-368).

Scenario: an agy native turn with 6 samplings of about 40k tokens each reports about 240k on the last step, so DSH compacts a session that is really at 40k. Claude's `result.usage` is cumulative over the query turn, so using it as a fallback has the same effect.

- **suggestion**：- Emit a `usage` chunk only when it is the prompt usage of that one sampling.
- For agy, omit usage (the meter falls back to its estimate), or derive per-sampling numbers from `usage_update.used`.
- Never emit Claude's `result.usage` as a step's usage.

### 10. Two real fork sources are missing from the design:
- The fork subagent backend, shipped by default, seeds each child with the parent's history while the parent's native turn is suspended on the delegation call. So every spawned child goes through forkSession of a live parent.
- User forks can be cut inside an open turn. DSH then closes it with 'forked' synthetic isError results, and forkSession up to that assistant message leaves a tool_use with no result.（should-change）

- **where**：§2.4 fork detection / §4.1 row B / §6.1 subagent amplification / scenario 8

- **problem**：Two real fork sources are missing from the design:
- The fork subagent backend, shipped by default, seeds each child with the parent's history while the parent's native turn is suspended on the delegation call. So every spawned child goes through forkSession of a live parent.
- User forks can be cut inside an open turn. DSH then closes it with 'forked' synthetic isError results, and forkSession up to that assistant message leaves a tool_use with no result.

- **evidence**：- subagent-fork-in-process/src/index.ts:1-7 and 40-52 (the completed-turn prefix of the parent's log) is listed in packages/bundle/base/cordis.patch.yml:390.
- The session-controller fork accepts any `atSeq` (commands.ts:224-264). buildForkSeed appends openTurnClosers({kind:'forked'}) (fork.ts:21-30, repair.ts:37-40).
- The child's history is then [..., a1(tool calls; replayState carrying the parent's nativeId), t_forked…, u_child].
- Codex `thread/fork` of a thread whose turn is still in progress is untested.

- **suggestion**：- In case B, after forking up to an assistant tool-call message, write DSH's synthetic results into the child transcript before the first prompt.
- For fork subagents, decide between forkSession of a live, suspended parent and seeding a fresh session.
- Add to the verification scenarios: 'fork at an open turn' and 'fork subagent spawned while the parent is suspended'.

### 11. An abort that lands while `usage` or `finish {tool-calls}` is in flight leaves DSH with no record of the tool call while the native side keeps it pending. The finally block says 'stopped at tool call → do nothing', so the call stays pending, and the next request cannot claim the placeholder. Claiming by nonce is fragile in other ways too: DSH silently drops replayState in two further situations.（should-change）

- **where**：§2.2 step 5 / §2.5 placeholder claim / §6.2 finally rule 3

- **problem**：An abort that lands while `usage` or `finish {tool-calls}` is in flight leaves DSH with no record of the tool call while the native side keeps it pending. The finally block says 'stopped at tool call → do nothing', so the call stays pending, and the next request cannot claim the placeholder. Claiming by nonce is fragile in other ways too: DSH silently drops replayState in two further situations.

- **evidence**：- agent.ts:484-486 runs `signal.throwIfAborted()` before `live.push(chunk)`. So the finish is never pushed, and DSH logs an interrupted message built from interruptedBlocks().
- interruptedBlocks() omits tool calls (assembler.ts:162-179) and carries no replayState. No tool results are written either, because ToolCallRecovery only tracks logged tool-call blocks (repair.ts:124-129).
- The next request is [u1, a1'(text only), u2]. n1 cannot be claimed, while X is still pending natively.
- The assembler drops replayState when `envelope.blocks.length` differs from the number of emitted blocks (assembler.ts:141-143).
- forAdapter strips replayState when the message's route is not currently registered to this adapter (index.ts:1009-1019).

- **suggestion**：- In finally: if the generator is returned while paused at or after the finish yield, DSH did not record the finish. Interrupt the pending calls and mark the session dirty.
- Let claims fall back to tool-call ids plus the text hash.
- Treat an unclaimable placeholder on a suspended session as dirty.
- Add a chunk-protocol test that runs the bridge's output through BlockAssembler and asserts that replayState survives.

### 12. DSH does emit an event when a session leaves memory, and the proposal ignores it. Without it, finished subagent children keep their Claude processes for the 10-minute idle timer. A burst of parallel subagents then exceeds the soft cap of 8.（should-change）

- **where**：§6.1 'DSH 没有「会话结束」通知' / D11 caps

- **problem**：DSH does emit an event when a session leaves memory, and the proposal ignores it. Without it, finished subagent children keep their Claude processes for the 10-minute idle timer. A burst of parallel subagents then exceeds the soft cap of 8.

- **evidence**：- core/session/src/index.ts:65-71 declares `session/disposed` ('the session … is no longer live in the store'); it is emitted at 1064-1070.
- `agent/disposed` is also used (agent-loop/src/index.ts:445-446).
- session-title already listens to it (session-title/src/index.ts:363-368).
- Fork and spawn subagents are both in the base bundle (cordis.patch.yml:385-391).

- **suggestion**：- On `session/disposed`, close the native process and pending entries but keep the registry entry for a later resume.
- Keep the timers and caps as a backstop.

### 13. Claude's `stop_reason: 'max_tokens'` is not mapped. DSH drops tool calls on a max-tokens finish. But the CLI dispatches MCP calls while the message is still streaming, so complete tool_use blocks before the cutoff already have pending calls that DSH will never answer.（note）

- **where**：§3.1 event-to-chunk table (no max_tokens row)

- **problem**：Claude's `stop_reason: 'max_tokens'` is not mapped. DSH drops tool calls on a max-tokens finish. But the CLI dispatches MCP calls while the message is still streaming, so complete tool_use blocks before the cutoff already have pending calls that DSH will never answer.

- **evidence**：- assembler.ts:135-140: on max-tokens, the assistant message keeps no tool-call blocks.
- §2.2 step 4: the CLI dispatches `tools/call` before `message_stop`.
- 〔推断〕 Claude Code's own output-limit recovery may continue the turn with an injected message while no DSH stream is attached, which the bridge would see as unattended output.

- **suggestion**：- Map max_tokens to finish 'max-tokens', interrupt any pending calls, and mark the session dirty.
- Add a V4 item: what the CLI does when it hits its maximum output tokens.

## 视角：evidence

The Claude part mostly holds up, and several of its central claims now have direct evidence. The ChatGPT part, as written, cannot finish a single tool step. The agy part labels its most important safety claim as observed when it was never exercised. Sections 5–6 miss three leak and stall paths that the Grok postmortem warns about.

I re-ran cheap probes. Scripts and logs are in /tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/bridge-challenge-evidence/ (out/*.json and *.log). They used haiku/low and gpt-6-luna/low, about 7 samplings each, with fake tools only and empty working directories under bridge-probe/verify/.

**Confirmed (supports the proposal):**
- Claude and Codex direct mode each held a pending external call for 420 s, and the same native turn then continued.
- `systemPrompt {type:'custom', snapshot:false}` replaces the prompt (getContextUsage: 46 tokens).
- A Claude `priority:'next'` message pushed while an MCP call was pending was queued and folded into the post-result request (user_message_uuids had both; reply "B-OK label=q STEERED"). The proposal's "推断" is now observed.
- Codex `turn/steer` during a pending direct call caused no sampling before the answer; it was inserted after the function output.
- On parent SIGKILL during a pending call, nothing was left behind: the claude CLI was reparented to init and exited after about 5 s; the codex app-server exited within 1 s. An idle agy also exited on parent SIGKILL and on stdin EOF.

**Contradicted or unsupported:**
- Codex's chosen "sampling ended" marker arrives only after the tool is answered.
- The Claude CLI replaces any tool result over its token limit with its own instructions.
- `rate_limit_event` comes after the message, not before the first block.
- The agy "refuse built-ins one by one" claim was never observed.
- Seeding and repair evidence is narrower than §4 relies on.
- In §5–6:
  - Codex threads cost 11–15 MB each and `thread/unsubscribe` does not unload them.
  - A `return()` while the generator awaits the next native event does not reach `finally`.
  - The one-shot Claude path combines options the SDK forbids.

Recommendation: approve the shared skeleton and Claude phase 1 only after the must-change items are fixed. Send ChatGPT back for a different end-of-sampling signal and real direct-mode repair evidence. Keep agy behind G1, with the label corrected.

### 1. The ChatGPT driver ends the DSH stream with finish{tool-calls} only when thread/tokenUsage/updated arrives. Codex emits that notification for the tool-call sampling only after the host has answered the dynamic tool call. So the DSH step never finishes, DSH never runs the tool, and the bridge never gets a result to answer with: every tool step deadlocks. The same applies to the usage chunk the bridge wants to send before finish. bridge-codex.md §3 (lines 125-127) lists tokenUsage before the answer, but its own raw timelines show the opposite order.（blocks-the-design）

- **where**：2.3 ChatGPT step 5; 3.2 stream-event table (thread/tokenUsage/updated row)

- **problem**：The ChatGPT driver ends the DSH stream with finish{tool-calls} only when thread/tokenUsage/updated arrives. Codex emits that notification for the tool-call sampling only after the host has answered the dynamic tool call. So the DSH step never finishes, DSH never runs the tool, and the bridge never gets a result to answer with: every tool step deadlocks. The same applies to the usage chunk the bridge wants to send before finish. bridge-codex.md §3 (lines 125-127) lists tokenUsage before the answer, but its own raw timelines show the opposite order.

- **evidence**：Raw logs of the existing probe:
- run-2026-11-26T07-44-00-718Z/timeline.txt lines 239-244 (s6, direct mode): item/tool/call at 146.8 s, rawResponse/completed at 146.8 s, host answer at 276.8 s, and only then thread/tokenUsage/updated {totalTokens:2180} at 276.8 s.
- run-2026-11-26T07-51-10-322Z/timeline.txt lines 109-115 (s9): sreq at 11.1 s, sres at 12.1 s, tokenUsage at 12.1 s, after the answer.

My re-run (bridge-challenge-evidence/codex-verify.log, direct mode, 420 s hold): item/tool/call and rawResponse/completed at 5.0 s; no tokenUsage for 420 s; sres at 425.0 s, then tokenUsage {totalTokens:1445}. account/rateLimits/updated also arrives only after the answer.

- **suggestion**：End the DSH stream on the experimental `rawResponse/completed` (requires thread/start.experimentalRawEvents:true), taking usage from it. Alternatively, end on the `rawResponseItem/completed function_call` items followed by response completion. Re-check in V5 that every item/tool/call of a sampling precedes rawResponse/completed when there are several calls. Record that this adds a second experimental dependency besides dynamicTools. Fix bridge-codex.md §3.

### 2. The model does not see DSH's tool result when the result is large. The Claude CLI replaces any MCP result over MAX_MCP_OUTPUT_TOKENS (default 25000 tokens, overridable server-side by the feature flag tengu_velvet_ibis.mcp_tool) with its own text. That text includes the absolute path of a file under ~/.claude/projects/<cwd>/<session>/tool-results/ and instructions to read the file with offset/limit or jq. With tools:[] the model cannot do that, so it answers from the CLI's instructions while DSH logs the full result. Codex truncates tool output to 10,000 tokens for luna, and agy probably truncates too. This breaks the proposal's core claim that the model sees DSH's tool results (model-visible ⟺ logged), and neither D7 nor any V-item mentions it.（must-change）

- **where**：3.1 tools/call handling; 1.2 weak points / D7 list; 3.2, 3.3

- **problem**：The model does not see DSH's tool result when the result is large. The Claude CLI replaces any MCP result over MAX_MCP_OUTPUT_TOKENS (default 25000 tokens, overridable server-side by the feature flag tengu_velvet_ibis.mcp_tool) with its own text. That text includes the absolute path of a file under ~/.claude/projects/<cwd>/<session>/tool-results/ and instructions to read the file with offset/limit or jq. With tools:[] the model cannot do that, so it answers from the CLI's instructions while DSH logs the full result. Codex truncates tool output to 10,000 tokens for luna, and agy probably truncates too. This breaks the proposal's core claim that the model sees DSH's tool results (model-visible ⟺ logged), and neither D7 nor any V-item mentions it.

- **evidence**：Re-run T2 (bridge-challenge-evidence/out/claude-verify-inner.json, with MAX_MCP_OUTPUT_TOKENS=400 to trigger it cheaply): a 9,620-char DSH result reached the model as "Error: result (9,620 characters across 301 lines) exceeds maximum allowed tokens. Output has been saved to /home/alex/.claude/projects/-tmp-…/087d1579-…/tool-results/mcp-dsh-big_doc-….txt. Format: Plain text Use offset and limit parameters … You MUST read the content from the file …". The model's final answer was a line of the CLI's instructions: "- If after a few attempts you cannot read the file (… no shell access), STOP retrying…".

Other evidence:
- CLI binary: `var …E=25000;function d(){let e=s.MAX_MCP_OUTPUT_TOKENS;…w("tengu_velvet_ibis",{})?.mcp_tool…return E}`.
- Codex catalog entry for gpt-6-luna (bridge-probe/codex/out/debug-models.json, unchanged in catalog-direct.json): "truncation_policy":{"mode":"tokens","limit":10000}.
- agy: bridge-agy.md:73, a 37 KB result raised context use by only ~3.8k tokens.

- **suggestion**：For Claude, set MAX_MCP_OUTPUT_TOKENS explicitly in the child env to a value the bridge chooses; for Codex, raise truncation_policy in the generated catalog. Whatever limit remains, apply it DSH-side or in the bridge before answering, and say so in the result, so that what DSH logs is what the model saw. Add a large-result scenario to V4, V5, V6 and to the ten real-account scenarios, and add this to D7 and `describe`.

### 3. Two guarantees hold only if the DSH host's environment has none of the CLI's own knobs set: unbounded holds ('挂起不设时限，时限由桥的回收计时管') and an un-truncated result. claudeChildEnv strips only /^(CLAUDE|ANTHROPIC)/, so MCP_TOOL_TIMEOUT, MCP_TIMEOUT, MAX_MCP_OUTPUT_TOKENS, BASH_* and similar pass through to the bridge's CLI. A user who set MCP_TOOL_TIMEOUT for their own Claude Code gets a hard wall-clock limit on every DSH tool, including approval waits; per the typings, progress notifications do not extend it. Conversely, CLAUDE_STREAM_IDLE_TIMEOUT_MS / CLAUDE_ENABLE_STREAM_WATCHDOG are always stripped, so the bridge cannot opt into the CLI's stream watchdog either.（must-change）

- **where**：3.0 子进程环境 (claudeChildEnv); 3.1 选项 '不设 … MCP timeout'; 1.1 '缺省没有超时'

- **problem**：Two guarantees hold only if the DSH host's environment has none of the CLI's own knobs set: unbounded holds ('挂起不设时限，时限由桥的回收计时管') and an un-truncated result. claudeChildEnv strips only /^(CLAUDE|ANTHROPIC)/, so MCP_TOOL_TIMEOUT, MCP_TIMEOUT, MAX_MCP_OUTPUT_TOKENS, BASH_* and similar pass through to the bridge's CLI. A user who set MCP_TOOL_TIMEOUT for their own Claude Code gets a hard wall-clock limit on every DSH tool, including approval waits; per the typings, progress notifications do not extend it. Conversely, CLAUDE_STREAM_IDLE_TIMEOUT_MS / CLAUDE_ENABLE_STREAM_WATCHDOG are always stripped, so the bridge cannot opt into the CLI's stream watchdog either.

- **evidence**：- /home/alex/.dsh/forge-subscription/providers/runtime/claude-sdk.js:27-39, the filter `/^(CLAUDE|ANTHROPIC)/i`.
- The CLI binary's env-name set includes "MAX_MCP_OUTPUT_TOKENS","MCP_CONNECT_TIMEOUT_MS","MCP_TIMEOUT","MCP_TOOL_TIMEOUT" and CLAUDE_STREAM_IDLE_TIMEOUT_MS, CLAUDE_ENABLE_STREAM_WATCHDOG.
- sdk.d.ts:694-696: "Hard wall-clock limit per call; progress notifications do not extend it".
- My 420 s hold (claude-verify.log: tool-call-arrived at 1056 ms, answered at 421057 ms) succeeded only because the script also stripped MCP_* (claude-verify.mjs).

- **suggestion**：Build the bridge's child env from an allowlist, or at least strip MCP_*/MAX_MCP_* and set the values the design depends on. Set the per-server `timeout` explicitly above the bridge's own suspension reclaim (for example reclaim + 10 min), so the bridge, not an inherited variable, decides when a hold ends. Decide deliberately whether to enable the CLI's stream watchdog.

### 4. The one-shot path for auxiliary requests opens Claude with persistSession:false and then seeds history through the sessionStore. The SDK typings forbid that combination, so compaction, title generation, timeline reports and auto-review on the Claude route have no working design. Separately, each one-shot call spawns a ~210 MB CLI process. These processes are not covered by the soft 8 / hard 16 cap (6.1 counts 活进程 of BridgeSessions), and DSH stamps purpose:'session-title' for every session, including each sub-agent. A burst of sub-agents plus their titles and compactions therefore spawns an unbounded number of 210 MB processes concurrently.（must-change）

- **where**：2.6 一次性调用 (Claude); 6.1 上限

- **problem**：The one-shot path for auxiliary requests opens Claude with persistSession:false and then seeds history through the sessionStore. The SDK typings forbid that combination, so compaction, title generation, timeline reports and auto-review on the Claude route have no working design. Separately, each one-shot call spawns a ~210 MB CLI process. These processes are not covered by the soft 8 / hard 16 cap (6.1 counts 活进程 of BridgeSessions), and DSH stamps purpose:'session-title' for every session, including each sub-agent. A burst of sub-agents plus their titles and compactions therefore spawns an unbounded number of 210 MB processes concurrently.

- **evidence**：- /home/alex/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:1963-1974 on sessionStore: "When set, the subprocess still writes to CLAUDE_CONFIG_DIR … Cannot be used with persistSession: false -- local writes are required for the mirror to function".
- bridge-claude.md:149: "sessionStore is @alpha and needs persistSession left on".
- The probe's seed run used persistSession:true (bridge-claude.mjs:514).
- RSS 205–225 MB per CLI: bridge-claude.md:25, 132.

- **suggestion**：For one-shot Claude calls, either persist into a throwaway session and delete it with deleteSession() afterwards, or put the history into the prompt as text, and test whichever is chosen. Count one-shot processes against the same process cap with a FIFO queue. Include them in the 6.4 stress test and in the 'every abandoned turn is interrupted' assertion.

### 5. An async generator that is parked on `await mailbox.next()` does not run its finally when the consumer calls return(). The return is queued until the next native event arrives. If the native goes quiet, the cleanup the postmortem demands ('消费者一走，上游立刻停') does not happen: no interrupt is sent and the mailbox stays attached. Examples of a quiet native: CLI api_retry backoff, agy's silent retries of up to 4 min, a stalled HTTP stream with the watchdog unset. Because 2.4 makes the next request on the same (sessionId, route) wait for the previous stream to end, a stalled native turns this into an indefinite hang of that DSH session. The plan says the signal path also ends in finally, but does not say that the signal listener wakes the pending await.（must-change）

- **where**：6.2 rule 3 ('生成器的 finally 是唯一的收尾处'); 2.4 ('同一个键同时只允许挂一个流 … 后来者等前一个结束 … finally 一定会释放')

- **problem**：An async generator that is parked on `await mailbox.next()` does not run its finally when the consumer calls return(). The return is queued until the next native event arrives. If the native goes quiet, the cleanup the postmortem demands ('消费者一走，上游立刻停') does not happen: no interrupt is sent and the mailbox stays attached. Examples of a quiet native: CLI api_retry backoff, agy's silent retries of up to 4 min, a stalled HTTP stream with the watchdog unset. Because 2.4 makes the next request on the same (sessionId, route) wait for the previous stream to end, a stalled native turns this into an indefinite hang of that DSH session. The plan says the signal path also ends in finally, but does not say that the signal listener wakes the pending await.

- **evidence**：bridge-challenge-evidence/asyncgen-return.mjs, run with node 24.22.3: the consumer calls return() at 103 ms while the generator awaits the mailbox; finally ('would call interrupt() now') runs at 3005 ms, only when the next event is delivered.

The seam doc (dsh-llm-seam.md:68-71) says the runtime cancels via `iterator.return()` when the consumer stops early. That is exactly the postmortem's trigger: sub-agent timeouts and the Stop button (grok-memory-leak-postmortem.md:10-11).

- **suggestion**：Race every mailbox wait against a per-stream abort promise that both the signal listener and a custom return() resolve. Either implement the stream as an explicit AsyncIterator whose return() runs cleanup immediately, or wrap the generator. Call interrupt directly from that path. Let a new request on the same key preempt a stale stream after a bounded grace period instead of waiting. Add a 6.4 case: return() and abort while next() is pending and the fake native stays silent forever; assert interrupt was called and the key is free.

### 6. Each loaded thread costs the per-account app-server 11–15 MB even with no turns. thread/unsubscribe answers 'unsubscribed' but does not unload the thread unless thread_unload_delay_secs is set. Even after unloading, most of the RSS is not returned. One long-lived per-account process therefore grows with every DSH session and sub-agent it has served. The '无 thread 满 10 分钟就退出' rule never fires under steady use. This is the postmortem's shape: a long-lived owner accumulating per-session state from abandoned sessions.（must-change）

- **where**：6.1 ChatGPT column ('账号进程里的一个 thread', '不另设上限', '闲置 30 分钟 thread/unsubscribe', '账号进程没有 thread 满 10 分钟就退出')

- **problem**：Each loaded thread costs the per-account app-server 11–15 MB even with no turns. thread/unsubscribe answers 'unsubscribed' but does not unload the thread unless thread_unload_delay_secs is set. Even after unloading, most of the RSS is not returned. One long-lived per-account process therefore grows with every DSH session and sub-agent it has served. The '无 thread 满 10 分钟就退出' rule never fires under steady use. This is the postmortem's shape: a long-lived owner accumulating per-session state from abandoned sessions.

- **evidence**：Zero-turn checks (no turn/start):
- bridge-challenge-evidence/out/codex-threads.json: 40 ephemeral threads raised RSS from 64 MB to 512 MB. After thread/unsubscribe on all 40 and a 3 s wait, thread/loaded/list still returned 40 and RSS was 495 MB.
- out/codex-threads-unload1.json, with -c thread_unload_delay_secs=1: 10 threads raised RSS from 66 to 220 MB. After unsubscribe, loaded/list returned 0 and thread/closed was emitted, but RSS stayed at 191 MB.

The proposal's own row says '每个 thread 的额外内存〔未测〕'.

- **suggestion**：Set thread_unload_delay_secs explicitly. Cap loaded threads per app-server process. Recycle the process (drain idle, wait for no active turn, restart, resume on demand) when RSS or thread count passes a threshold. Add a real-app-server zero-turn soak (thread/start × N, unsubscribe, loaded/list, RSS) to the phase-2 verification next to the fake-runtime stress test.

### 7. Only half of this claim was observed: that the built-ins stay, per agy's log. The other half, that built-ins can be refused one by one, was never exercised. No built-in tool ever asked for permission in any run, so it is unknown whether request_permission fires for each built-in, whether a deny is honoured, and what the model sees afterwards. This is the safety core of G1, and the table presents it as established. The 3.3 mapping also assumes there is something to refuse; for a read-only built-in that runs without asking, ACP only sends a tool_call notification after the fact.（must-change）

- **where**：1.1 table, Antigravity 工具桥 ('内置工具去不掉，只能逐次拒绝〔实测〕'); 3.3 chunk table (内置工具 → 拒绝)

- **problem**：Only half of this claim was observed: that the built-ins stay, per agy's log. The other half, that built-ins can be refused one by one, was never exercised. No built-in tool ever asked for permission in any run, so it is unknown whether request_permission fires for each built-in, whether a deny is honoured, and what the model sees afterwards. This is the safety core of G1, and the table presents it as established. The 3.3 mapping also assumes there is something to refuse; for a read-only built-in that runs without asking, ACP only sends a tool_call notification after the fact.

- **evidence**：- bridge-agy.md:53: "No built-in tool was requested during the probe."
- bridge-agy.md:77: help text says default mode asks only "before edits and commands" ([read], not run).
- bridge-agy.mjs:184-194: the probe's deny path exists but has no recorded hit in any out/*.json.

- **suggestion**：Relabel as 〔未测〕 ('只能逐次拒绝' is the hypothesis G1 tests). Extend G1: besides 'do read-only built-ins ask', record that a deny of a built-in actually prevents execution and the exact text the model receives. Specify what the bridge does when a built-in tool_call arrives with no permission request (abort the turn and mark it dirty, rather than 'refuse').

### 8. In the proposal's own configuration (includePartialMessages:true), rate_limit_event arrives after message_stop, i.e. after every content block has already been streamed and committed. It is also not emitted for every sampling. So the step-2 picture ('rejected' seen before the first chunk means a pre-first-chunk failure) is not what was observed. The shape of a real rejection was never seen. The FINDINGS line the proposal relies on was measured without partial messages and only says 'before the first assistant message'.（should-change）

- **where**：1.1 额度信号 Claude ('每次第一个响应之前有 rate_limit_event'); 2.2 step 2; 3.1 table; 5.1 first row

- **problem**：In the proposal's own configuration (includePartialMessages:true), rate_limit_event arrives after message_stop, i.e. after every content block has already been streamed and committed. It is also not emitted for every sampling. So the step-2 picture ('rejected' seen before the first chunk means a pre-first-chunk failure) is not what was observed. The shape of a real rejection was never seen. The FINDINGS line the proposal relies on was measured without partial messages and only says 'before the first assistant message'.

- **evidence**：- bridge-probe/claude/out/bridge-claude-tools.json: message_stop at 1469 ms, rate_limit_event at 1473; message_stop at 156698, rate_limit_event at 156700.
- bridge-claude.md:101-102 shows the same order.
- My re-run (claude-verify.log): message_stop at 1038, rate_limit_event at 1039; message_stop at 421478, rate_limit_event at 421479. T2's first sampling (421958 message_stop) had none.
- FINDINGS.md:91.

- **suggestion**：Treat rate_limit_event purely as a reading update. Detect pre-output failure from assistant.error, result.is_error / terminal_reason and api_retry exhaustion, and keep the commit rule (first content block) independent of it. Correct the 1.1 cell and step 2. Mark the rejected path as unobserved and add it to the first-real-failure review list.

### 9. Every ChatGPT repair path in the table rests on evidence gathered only in code mode, on ephemeral threads, or only from the schema. D4 rejects code mode, and 3.2 requires non-ephemeral threads. In detail:
- inject_items was observed only on an ephemeral thread in code mode.
- Whether injected items persist and survive thread/resume after a restart, which is the reason threads are non-ephemeral, is unobserved; injected items are not ThreadItems.
- revert and fork address turn ids, so a prefix that came from inject has no turn id to revert or fork to.
- turn/interrupt was observed only in code mode.
- thread/revert, which E uses for every mid-stream Stop, is schema-only.
- Non-ephemeral fork is untested.（should-change）

- **where**：4.1 ChatGPT column (C, D, E, F 'thread/revert', B 'thread/fork'); 1.1 历史重建; 3.2 取消与关闭

- **problem**：Every ChatGPT repair path in the table rests on evidence gathered only in code mode, on ephemeral threads, or only from the schema. D4 rejects code mode, and 3.2 requires non-ephemeral threads. In detail:
- inject_items was observed only on an ephemeral thread in code mode.
- Whether injected items persist and survive thread/resume after a restart, which is the reason threads are non-ephemeral, is unobserved; injected items are not ThreadItems.
- revert and fork address turn ids, so a prefix that came from inject has no turn id to revert or fork to.
- turn/interrupt was observed only in code mode.
- thread/revert, which E uses for every mid-stream Stop, is schema-only.
- Non-ephemeral fork is untested.

- **evidence**：- bridge-codex.md:169-185: s5 'on a new ephemeral thread', code mode.
- bridge-codex.md:182: 'Seeded items do not show up as ThreadItems (thread/items/list: "not supported yet")'.
- bridge-codex.md:188: fork/revert '[S]'.
- bridge-codex.md:153-157: interrupt in s3, code mode.
- bridge-codex.mjs:330-332 and 406-408: inject only with ephemeral:true.

- **suggestion**：Before phase 2, add to V5:
1. Inject on a non-ephemeral thread in direct mode, restart the process, thread/resume, and check the raw context echo or recall.
2. turn/interrupt in direct mode, then thread/revert and continue.
3. Revert or fork across an injected prefix.

Until then, mark the C/D/E/F ChatGPT cells as unverified rather than 'schema'.

### 10. The seeding evidence is one fresh synthetic transcript of 4 rows. It had no thinking blocks or signatures, no message with several tool calls, no parallel results, and no rewrite or truncation of a transcript the CLI itself wrote. The repair, migration and fork plans depend on all of those. The store also receives CLI-internal rows the plan never mentions, which any truncate or rewrite must preserve or reconstruct. Replaying signed thinking from DSH's logged reasoning (display:'summarized') is asserted without a label and was never run.（should-change）

- **where**：1.1 历史重建 Claude; 2.5 replayState ('同一家同一模型的 thinking 可以带签名重放'); 4.1 Claude rows B/C/D/E; D3

- **problem**：The seeding evidence is one fresh synthetic transcript of 4 rows. It had no thinking blocks or signatures, no message with several tool calls, no parallel results, and no rewrite or truncation of a transcript the CLI itself wrote. The repair, migration and fork plans depend on all of those. The store also receives CLI-internal rows the plan never mentions, which any truncate or rewrite must preserve or reconstruct. Replaying signed thinking from DSH's logged reasoning (display:'summarized') is asserted without a label and was never run.

- **evidence**：- bridge-claude.mjs:499-504: four rows, ids toolu_seed_0001, no thinking.
- bridge-probe/claude/out/bridge-claude-seed.json: appendedTypes = queue-operation×2, user, attachment×7, assistant, attachment, last-prompt, mode, cost-state.
- bridge-claude.md:150: thinking replay 'Not tested'.

- **suggestion**：Add to V2/V3:
- seed rows with same-model thinking and signature taken from DSH's stored text;
- a message with three tool_use blocks and the matching results;
- truncating a CLI-written store mid-history, including the attachment rows, and resuming.

Label the 2.5 thinking claim 〔推断〕 until then.

### 11. The reclaim and recovery steps do not fit together. A′/H says the bridge will strip the two rows the CLI inserts after a crash ('[Tool call interrupted…]' and 'No response requested.') and splice in DSH's result. Reclaiming via interrupt() writes different rows: a rejected tool_result with a long 'The user doesn't want to proceed…' text, plus '[Request interrupted by user for tool use]' and an error result. So the path most often taken after a long approval wait is the one the A′ rewrite does not cover.（should-change）

- **where**：6.1 挂起回收 Claude ('挂起 60 分钟：interrupt()，再关进程'); 6.3; 4.1 A′/H Claude

- **problem**：The reclaim and recovery steps do not fit together. A′/H says the bridge will strip the two rows the CLI inserts after a crash ('[Tool call interrupted…]' and 'No response requested.') and splice in DSH's result. Reclaiming via interrupt() writes different rows: a rejected tool_result with a long 'The user doesn't want to proceed…' text, plus '[Request interrupted by user for tool use]' and an error result. So the path most often taken after a long approval wait is the one the A′ rewrite does not cover.

- **evidence**：- bridge-claude.md:120-129: rows written by interrupt with a pending call.
- bridge-claude.md:156-158 and bridge-probe/claude/out/bridge-claude-resume-after-kill.json: rows inserted after SIGKILL.
- The proposal's A′ text: '去掉这两行'.

- **suggestion**：Reclaim by close() without interrupt, provided V2 confirms the transcript then ends at the dangling tool_use, as it did after SIGKILL. Otherwise specify the A′ rewrite for both synthetic patterns and test both.

### 12. Nothing shows agy releasing a per-session MCP connection in the default shared-process mode. The only DELETE observed came with --process-per-session. After a worker died, the old MCP session was never closed and its pending tools/call was never cancelled. With one path per session, the plugin's loopback server keeps one transport, one Server object and possibly a pending handler for every agy session the account process has ever opened. 6.1 lists no resource for the endpoint at all.（should-change）

- **where**：3.3 MCP 端点 (per-session random path); 6.1 agy column; 6.3

- **problem**：Nothing shows agy releasing a per-session MCP connection in the default shared-process mode. The only DELETE observed came with --process-per-session. After a worker died, the old MCP session was never closed and its pending tools/call was never cancelled. With one path per session, the plugin's loopback server keeps one transport, one Server object and possibly a pending handler for every agy session the account process has ever opened. 6.1 lists no resource for the endpoint at all.

- **evidence**：- bridge-probe/agy/out/handshake.json: session/close at 6223 ms, no DELETE or transport-closed afterwards.
- handshake-pps.json: session/close at 6925, then 'DELETE /mcp' and transport-closed at 6927.
- kill-t10.json: a new MCP session was initialized at 16572 after the worker kill; no DELETE ever came for the old one.
- bridge-agy.md:137: "The pending MCP call was not cancelled on the server side."

- **suggestion**：Make the bridge own the endpoint's lifetime: close the transport and Server for a path when its BridgeSession closes, and on -32603 or process exit release every pending call on that path. Add an agy check: open/close N sessions and count live MCP transports in the plugin.

### 13. After every reply, the ledger's last entry is a placeholder that can be claimed only through the replayState nonce. If DSH does not hand replayState to the re-registered adapter after a restart or scope reload, every session takes the repair/rebuild path after any restart. The seam doc says replayState goes to the same adapter instance. Scope reloads also close every native process, so every session suspended on an approval becomes A′, which needs C-resume (unverified) and otherwise fails with RESYNC. V7, the check that settles this, is not in step 0.（should-change）

- **where**：2.5 replayState ('重启后插件重新注册同名路由，仍然算同一个实例〔…未运行验证〕'); 6.1 '改配置会重启整个 fiber'; 7 第 0 步 (V1, V2, V4 only)

- **problem**：After every reply, the ledger's last entry is a placeholder that can be claimed only through the replayState nonce. If DSH does not hand replayState to the re-registered adapter after a restart or scope reload, every session takes the repair/rebuild path after any restart. The seam doc says replayState goes to the same adapter instance. Scope reloads also close every native process, so every session suspended on an approval becomes A′, which needs C-resume (unverified) and otherwise fails with RESYNC. V7, the check that settles this, is not in step 0.

- **evidence**：- dsh-llm-seam.md:145-147: 'handed back only to the same adapter instance that owns the route (index.ts:1009-1023)'.
- /home/alex/.dsh/forge-subscription/plugin.js:97-101: the adapter is created inside ctx.inject(['llm']) and disposed with that scope.
- Proposal 2.5 rule 2 requires nonce, call ids and text hash to all match.

- **suggestion**：Move the V7 'replayState after restart and scope reload' check into step 0. Add a fallback that claims the placeholder by tool-call ids plus text hash when replayState is absent. State in 4.3 how often A′ is expected, given scope reloads, not just host restarts.

### 14. The longest hold observed is now 420 s on both Claude and Codex direct mode; it was 130 s in the original probes. The 60-minute reclaim default and holds of 'hours' remain beyond the evidence. For Codex the bound is explicitly unknown ('V5 测出来再定'), yet D11 already proposes 60 min for it.（note）

- **where**：1.1 工具桥 (Claude/ChatGPT holds); 6.1 挂起回收 60 分钟; 2.2 step 6 ('可能几小时')

- **problem**：The longest hold observed is now 420 s on both Claude and Codex direct mode; it was 130 s in the original probes. The 60-minute reclaim default and holds of 'hours' remain beyond the evidence. For Codex the bound is explicitly unknown ('V5 测出来再定'), yet D11 already proposes 60 min for it.

- **evidence**：- bridge-challenge-evidence/claude-verify.log: hold from 1056 to 421057 ms, then the same turn continued (result 'HELD-OK label=p after 420s', num_turns 2).
- codex-verify.log: answer at 425.0 s, same turn completed at 429.3 s.
- agy stays at a hard 180 s (bridge-agy.md:16).

- **suggestion**：Run one 60–70 min hold per runtime (one or two samplings each, cheap) as part of V4/V5 before fixing D11, and set the reclaim default to the verified bound.

### 15. Direct-mode steering during a pending call is now observed. Structurally it works: same turn, no sampling before the answer, steer text inserted after the function output. But in the one run, luna re-issued the identical slow_echo call after seeing the steer and ignored the steer instruction. For a side-effecting DSH tool this means a second approval and execution of a call the user already approved.（note）

- **where**：3.2 插话 (direct mode 〔未测〕); 2.2 variant '挂起期间用户插话' for ChatGPT

- **problem**：Direct-mode steering during a pending call is now observed. Structurally it works: same turn, no sampling before the answer, steer text inserted after the function output. But in the one run, luna re-issued the identical slow_echo call after seeing the steer and ignored the steer instruction. For a side-effecting DSH tool this means a second approval and execution of a call the user already approved.

- **evidence**：bridge-challenge-evidence/codex-verify.log T2: steer at 436.4 s; no rawResponse until the answer at 445.4 s; then 'message user "Also end your reply with the word PINEAPPLE."', a new function_call slow_echo {"text":"q"} at 453.3 s, and the final answer 'echo: q' without the steer word.

- **suggestion**：In V5, repeat steer-while-pending a few times and measure duplicate calls. If they recur, prefer queueing the user's text as the next turn over steering for ChatGPT.

### 16. Two V5 questions are already answered by existing evidence:
- The skills developer block is still present in direct mode.
- The luna catalog entry has no supports_parallel_tool_calls key, although bridge-codex.md:76 says it does. Direct mode may never produce parallel calls, so the 'parallel calls in one sampling' design branch may be moot. DSH would then see one call per step, as with agy.（note）

- **where**：3.2 系统提示 ('skills 说明 … 在直连模式里是否还在，V5 核对'); 2.3 parallel calls

- **problem**：Two V5 questions are already answered by existing evidence:
- The skills developer block is still present in direct mode.
- The luna catalog entry has no supports_parallel_tool_calls key, although bridge-codex.md:76 says it does. Direct mode may never produce parallel calls, so the 'parallel calls in one sampling' design branch may be moot. DSH would then see one call per step, as with agy.

- **evidence**：- codex-verify.log at 1.4 s: 'message developer [{"text":"<skills_instructions>\n## Skills…'.
- s9 timeline line 102 shows the same.
- In bridge-probe/codex/out/debug-models.json, the gpt-6-luna entry has no '*parallel*' key at all (only tool_mode / multi_agent_version differ in catalog-direct.json).

- **suggestion**：Record the skills block in D7 as confirmed. Check the outgoing Responses request (parallel_tool_calls) in V5 before designing for parallel direct calls.

### 17. The extra title-generation requests are accepted as a quota cost, but the SDK has a `title` option that by its typings suppresses auto-generation. It is unknown whether that also removes both extra requests.（note）

- **where**：3.1 进程与内存 ('CLI 每个会话自己还会发约 2 次小请求 … 推测是起标题')

- **problem**：The extra title-generation requests are accepted as a quota cost, but the SDK has a `title` option that by its typings suppresses auto-generation. It is unknown whether that also removes both extra requests.

- **evidence**：sdk.d.ts:2632-2639: 'title?: string … When provided, the session uses this title instead of auto-generating one from the first user message.'

- **suggestion**：Pass a fixed `title` and check result.modelUsage in V4 to see whether the two ~1.2k-token requests disappear.
