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

---

# 第二版的挑错意见（2026-11-26）

两名评审各自审了提案第二版（v2）。下面用中文转述两人的结论，再逐条记下意见和处置。修订者先回到 DSH 源码、探针日志和评审补测日志，逐条核对了每条意见，核对结果写在每条的「核对」里。核对后 20 条新意见全部成立，提案已按它们改成 v3（`model-bridge.md`），处置汇总在 v3 的 8.3 节。

标记：〔读〕读过源码那一行；〔实测〕跑过或读过运行日志；〔推断〕推理。

## 视角：seam（对照 DSH 源码）

**结论：暂不能批准，但 v2 是实打实的进步。**
- 单一的重建路径堵上了 v1 seam #2、#4、#5、#10、#11、#13 的结构性漏洞。评审逐条对过源码：克隆版和安装版 10 个包的 `src` 逐字节相同，安装版 `lib` 在 agent-loop `lib/index.js:801-805`、compaction-basic `lib:980,1004` 处也一致。
- v2 仍然出问题的地方是代价和频率，两者都直接影响 D1。
- 评审按源码走了 7 个场景：
  1. **40 步工具循环：** 压力越线后，每个 pre-step 都把超过 8192 字符的结果裁短，包括原生已经收到的。每次都是前缀改写，也就是一次重建。只裁剪不新增 user 消息，尾部停在 `t_N`，所以都是带续跑话的 C-resume。按评审的模型，30–50 KB 结果时首次重建在第 10–16 步，之后间隔缩到 2 步，100 步里只有一次摘要。v2 的「每 20–35 步一次」是错的；P-D1 用 10 KB 结果，会把这个现象基本藏住。摘要之后运行时上下文会重新放入，所以摘要那次的重建通常以 user 结尾。
  2. **挂起时切到别的路由再切回：** 能用。`request/header` 事件关掉原生，切回时以换模型通知为尾部重建。
  3. **DSH 重启：** 会补上收尾结果，下一请求以 user 结尾，是重建；有没有额外的行取决于 P-C1(c)。
  4. **停止落在结束块上：** 安全，但 v2 给的一条理由错了：中断消息保留 `replayState`，nonce 能认领。安全靠的是规则 4。
  5. **分叉子代理：** 子会话只种父会话已完成的回合，重建干净。但子会话和它的标题调用会把进程数推过软上限，上限随即挤掉挂起的父会话。
  6. **auto-review：** 正确地走一次性路径；但一步里每个并行调用各一次（最多 10 个），这一阵同样会挤掉挂起的主会话。
  7. **销毁：** `session/disposed` 能到达插件根 ctx 时路径是对的，但这一点没验证；之前靠闲置计时兜底。
- 必须改一条：重建频率模型，并让 D1 和第 1 期停止条件用它。应改四条：溢出路径以 retain 0 清掉历史、ChatGPT 跨采样相加 usage、上限挤掉自己所服务的会话、P-D1 的设置不对。
- 没验证：P-C1、P-X 的任何行为；根 ctx 能否收到 `session/disposed`；auto-review 的审查是否真的并发。模拟脚本：`<scratch>/seam-v2/prune_sim.py`。

**v1 问题的复核**

| v1 # | 评审判定 | 评审说明（缩写） | 处置 |
|---|---|---|---|
| seam #1 | 部分解决 | 机制对了；频率模型错了：越线时裁剪器改写已投递的结果，只裁剪的重建每 2–12 步一次、都带续跑话；C-resume 本身（多结果、续跑采样里 MCP 已连上）仍待 P-C1 | 改设计：4.2 改为按越线计并给出模拟表；新增 D6；D1 后果重写；P-D1 和停止条件改（见 S1） |
| seam #6 | 部分解决 | 重试当重建、`maxRetries:2` 与 llm-retry 一致；但 500000 字符的溢出路径其实是 retain 0 的整段摘要，K 行说「多半有提示行」也不对 | 改设计（见 S2） |
| seam #7 | 部分解决 | 重启重新规划对了；但种子以工具结果结尾再推 user 时模型看到什么，仍待 P-C1(c)，2.5 和 D1 不该写「无」 | 改设计：evidence E1 已实测出这种形状会有 NRR，2.5 改为逐行标注，列入 D3 |
| seam #8 | 部分解决 | 调用方字段都处理对了，auto-review 的 `readDecision` 也接受推理加一个文本块；但一次性调用计入上限后，软上限的挤掉规则会杀掉它们所服务的主会话 | 改设计（见 S4） |
| seam #9 | 部分解决 | Claude、agy 修好了；ChatGPT 跨两次采样相加 usage，又把读数抬高约一倍 | 改设计（见 S3） |
| seam #12 | 部分解决 | 监听写明了；但事件经 `ctx.events.dispatch('emit', [carrier, …])` 发出，根 ctx 能否收到取决于 cordis 的 carrier 过滤，未测 | 保持：仍列在 P-D1，计时和上限兜底；v3 在 P-D1 里写明了 carrier 这一点 |

**新问题**

#### S1（必须改）重建频率只按摘要算

- **位置：** 摘要 #4、#12；4.2 频率段与 A 行；4.3；D1；第 7 节第 1 期停止条件；P-D1。
- **问题：** 缺省档案下，每次压力越线，裁剪器都把超过 8192 字符的结果原地改写，包括原生已经原样收到的，这就是前缀不符，必须重建。只裁剪时不新增 user 消息，尾部是 `t_N`，每次都是带续跑话的 C-resume。裁剪后读数降掉裁下的量，下一次越线在「裁下的量 ÷ 每步增长」步之后；裁下的比例小于增长时，间隔收敛到 2 步，直到摘要终于发生。摘要本身也比 v2 设想的少。
- **证据（评审）：** `compaction-basic/src/index.ts:362-367`；`compaction-tool-result-pruner/src/index.ts:139-183`；安装版 `dsh-base/cordis.patch.yml:446-451`、`:435-438`；`runtime-context.ts:58-63,73-76`；模拟 `prune_sim.py`：30 KB 时第 16、28、37、44、50、55、59、62、64、66 步重建，第 70 步唯一一次摘要；50 KB 每 8 步降到每 2 步；10 KB 第 42 步前没有重建。
- **建议：** 换掉 20–35 步的数；按真实频率重写 D1；P-D1 量 10、30、50 KB 下每 40、100 步的重建次数；考虑「按裁剪器格式预先投递」并交主人决定；重写「每 5 步以内就停」的停止条件。
- **核对：** 成立。〔读〕`compaction-basic/src/index.ts:343-381`：越线才调 `pruneSession`，再测，低于阈值返回 null；`pruner/index.ts:136-183`：遍历表面上全部 `tool/result`，超限的以 `surfaceOp replace` 原地替换，不区分是否已投递；裁剪器只被 compaction-basic 的 `:321`、`:365` 两处调用；安装版配置 8192/4096/1024、spill-policy 12500 与评审一致；`runtime-context.ts:57-66`：只有替换事件引用了保留快照的 seq 才清空，裁剪的替换引用的是工具结果，不会触发。安装版与克隆版这几个包 `src` 一致（我另做了 `diff -rq`）。〔推断〕我扩展了模拟（`<scratch>/seam-v3/prune_sim3.py`，150 步，三种策略），评审的数字复现了；稳定后每约 47 步一轮，10/20/30/50 KB 分别 5/8/9/12 次重建；摘要总在第 70、117 步。
- **处置（改设计）：** 4.2 改为「重建频率 = 越线次数」，给出机制、模拟表和稳定后的频率；A 行写明每次约 13 万 token 缓存写入（Claude）或约 19 万 token 不走缓存的输入（ChatGPT）；新增主人决定 D6（原样投递 / 首次裁剪后预先按裁剪器格式投递），并写明预先裁剪的代价：模型第一次看到全文的比例从 73–93% 降到 14–67%，且违反「模型看到的 = DSH 记下的」；建议 D1 接受、D6 原样，D1 不接受时 D6 必须选预先裁剪；4.5 补一条理由（原生留全文会先撑爆窗口）；P-D1 改在 200000 窗口下测 10/30/50 KB 各 150 步并逐次越线对照模拟；停止条件改为「重建多于越线次数 + 头部变化 + 回收」。

#### S2（应改）超大结果的溢出路径会清空历史

- **位置：** 3.1「单个结果超过 500000 字符」；4.2 K；第 7 节真账号验证第 11 项。
- **问题：** 溢出触发不只是裁剪后重发，还会以 retain 0 把除最后一组平衡调用和结果之外的整段历史摘要掉，哪怕会话远低于阈值；Claude 路由上还多一次一次性摘要。缺省 spill-policy 下结果到不了 50 万字符，场景 11 也没法用普通 DSH 工具驱动。
- **证据（评审）：** `compaction-basic/src/index.ts:320-326`；`region.ts:118-150`；`index.ts:228-271`、`config.ts:106`；`cordis.patch.yml:435-438`。
- **核对：** 成立。〔读〕`index.ts:320-326` 的 `context-overflow` 分支：`pruneSession` → `measure` → `selectCompactableRange(…, 0)` → `compactRegion`；`config.ts:106` `maxOverflowRetries ?? 1`；spill-policy README「What the model sees」。另〔推断〕：即使去掉 spill-policy，50 万字符约 12.5 万 token，加上系统提示和工具表，下一个 pre-step 已越过 Claude 阈值 134464，DSH 会先裁剪，桥根本收不到。
- **处置（改设计）：** 3.1 改写为「安全网，平常走不到」，写明对 spill-policy 的依赖和上面的推断；走到时接受 retain 0 的整段摘要并写进 `describe`（另一选择是报不可重试的错，但那个结果不会从请求里消失，会话会永远卡住，所以不采用）；K 行更正为「retain 0 摘要后重建，尾部多半是运行时上下文 user」；场景 11 改在去掉 spill-policy 的测试档案里跑，600k 只核对 DSH 在请求前已裁剪；安全网只在离线测试第 8 项里走。

#### S3（应改）ChatGPT 跨两次采样相加 usage

- **位置：** 3.2 usage。
- **问题：** 每次采样的输入都含完整上下文，相加约等于把提示算两遍。DSH 以它为压力基线，会提前裁剪和摘要，在桥上就是多余的重建和不走缓存的整段输入。v1 seam #9 的抬高换了个地方又出现。
- **证据（评审）：** `token-meter/src/index.ts:57-61,163-176`；`compaction-basic/src/index.ts:343-381`。
- **核对：** 成立。〔读〕`usageTokens = input + cacheRead + cacheWrite + output`；最近一次调用的 usage 不小于估价时就当基线。Codex 探针报告自己也写过「把 n 加进 n+1 会让基线翻倍」（`bridge-codex-v2.md`）。
- **处置（改设计）：** 3.2 改为只报最后一次采样的输入、缓存、输出；前一次的输出 token 只记进桥诊断（DSH 没有单独的计费通道）；离线验证第 2 项加 token-meter 断言。

#### S4（应改）进程上限挤掉辅助请求所服务的会话

- **位置：** 6.1 上限行；2.6；4.2 H。
- **问题：** auto-review 一步最多 10 个一次性调用；分叉或 spawn 子会话各占一个 CLI 加一个标题调用，而父会话挂在委派调用上。两种突发都会超过 8，按 v2 的顺序挤掉的正是它们所服务的会话，结果回来时要 J 类重建加续跑话。v2 也没写主请求遇到硬上限 16 时怎么办。
- **证据（评审）：** `agent-loop/src/constants.ts:6`；`auto-review/src/index.ts:756-762`（并发是推断）；`subagent-fork-in-process/src/index.ts:66-75`；v2 6.1 原文。
- **核对：** 成立。〔读〕并行上限 10；auto-review 在 `tools/pre-execute` 里对每个执行各调一次 `classifyRisk`（`:740-762`）；另外读到辅助请求都带它所服务的会话的 `sessionId`（`summarizer.ts:157`，`auto-review/src/index.ts:688`），所以桥能知道一次性调用属于哪个会话。
- **处置（改设计）：** 6.1 新增「Claude 进程上限」规则：按 `sessionId` 保护有排队或进行中一次性调用的会话；保护挂在委派调用上的会话（工具名表 `delegatingTools`，P-D1 核对 DSH 的实际名字）；保护正在流式的会话；一次性调用不因软上限触发挤掉；硬上限时先挤不受保护的会话，没有可挤的：摘要调用关掉它所服务的会话的原生让出名额，其它一次性调用排队最多 2 分钟后挤掉它所服务的会话，主请求最多等 30 s，再不行以 `SERVER` 失败并带 `providerRetryAfterMs`，不经 selection、不给账号记冷却。**部分不采纳：** 评审建议用 `RATE_LIMIT`；本路由的重试名单里没有 `RATE_LIMIT`（额度类由桥自己换号），DSH 不会重试它，所以用 `SERVER`。两种突发加进 6.4。

#### S5（备注）摘要后的空 system 变成光秃秃的 `[system]` 行

- **问题：** 摘要后 DSH 重写头部，并把中途每条 system 换成空 system；v2 只删空 user，空 system 会被转成没有内容的 `[system]` user 行。
- **证据（评审）：** `system-prompt/src/index.ts:842-859`；`projection.ts:39-42`；`llm-streaming.md:819`。
- **核对：** 成立。〔读〕`system-prompt/src/index.ts:842-859` 把非空的中途 system 换成 `content: []`。请求里会不会真带着空 system（`llm-streaming.md:819` 说不产生模型消息）我没核对，P-D1 记录。
- **处置（改设计）：** 2.3 的 M 删掉没有非空文本的 system 消息，指纹和种子里都不出现。

#### S6（备注）「DSH 拉到 done 后中止，占位认领不了」的理由错了

- **问题：** DSH 记下的中断消息带着这次的 `replayState`，只含文本和推理，nonce 认领会成功；会话仍是 `suspended`，R 里没有结果，规则 4 会重建，结果安全，但账本记下的指纹与 DSH 的内容不符。
- **证据（评审）：** `agent.ts:484-488,492-509`；`assembler.ts:141-148,164-180`。
- **核对：** 成立。〔读〕`agent.ts` 中断分支用 `live.interruptedBlocks()` 做内容、`live.replayState` 做 `replayState`；`interruptedBlocks()` 只留文本和推理。
- **处置（改设计）：** 认领要求 nonce **且**工具调用 id 集合相等（2.3）；6.2 的理由改正；对账表测试加这一例。

#### S7（备注）P-D1 用 `modelPolicies` 压窗口做不到

- **证据（评审）：** `compaction-basic/src/config.ts:26-36`；`index.ts:349-358`。
- **核对：** 成立。〔读〕策略键只有 `thresholdRatio`、`headroomTokens`、`retainRatio`、`retainTokens`、`summarization*`、`maxTokens`、`compactionRetries`、`maxOverflowRetries`；窗口来自 `ctx.llm.resolveModelInfo` 的 `info.context.contextWindow`。
- **处置（改设计）：** P-D1 的窗口由测试路由的 `resolveModel` 报；主测用 200000（与 E6 一并），辅测 100000 核对阈值 34464。

## 视角：evidence（对照探针）

**结论：按这一视角，还不能批准，但已没有挡住设计的问题。**
- v1 的阻塞项 evidence #1 已由真实运行解决：v2 的 9/9 次采样里 `rawResponse/completed` 都先于回答（`bridge-codex-v2.md:29,80-83`），评审自己 420 s 的直连临时 thread 也是如此（`codex-verify.log:4,21-24`）。
- 大多数〔实测〕都对得上运行，例外有四：环境白名单标「同 v2 探针」，探针其实用黑名单；「种入的 thinking 不进模型输入」在探针里是推断；max_tokens 路径标〔实测 §F3〕，但那次工具在 `message_stop` 之前就答了；ChatGPT「续跑不加话」只在持久 thread 上跑过，3.2 写了，摘要没写。
- 评审补测 5 次 haiku/low 采样（`bridge-probe-v2/verify/out-{ab,c,c2}.json`）：P-C1(a)(b) 各过一次，两个结果倒序的 C-resume 都用上了，续跑采样还经进程内 MCP 调成了 DSH 工具（MCP 584 ms 已连上，587 ms 才开始采样）；P-C1(c) 发现 v2 漏了的东西：种子以工具结果结尾再推用户消息，没有续跑话，但 CLI 写了一条 DSH 不记的助手行「No response requested.」，而这是最常见的重建形状；第三次意外撞上 `stop_reason:'refusal'`，v2 没映射，CLI 会自己再采样并报 `success`。
- 对照泄漏复盘：规则 3 满足；规则 1 由有界信箱代替，可以接受；规则 2 在 6.2 草图里有缺口；规则 4 的压力测试直接调桥的迭代器，测不出探针 E 的那种失败。
- 有几道门槛抓不到它们要抓的东西：P-D1 和场景 7 用缩小的窗口；P-X1 用 inject 回显核对大结果；ChatGPT 启动自检测的是 `rawResponseItem` 回显而不是 `rawResponse/completed`；P-X4 只有 5 次且没有阈值；Claude 证据和真账号验证全是 haiku/low。
- 第 1 期前需要：公开新的合成行（或种法绕开它）、补上 6.2 的缺口、压力测试走 DSH 真实包装层、校准频率门槛。

**v1 问题的复核**

| v1 # | 评审判定 | 评审说明（缩写） | 处置 |
|---|---|---|---|
| evidence #2 | 部分解决 | Claude 解决；ChatGPT 的 P-X1 用 inject 回显核对，可能假通过，实际回答路径也不是 inject；要末尾暗号 | 改设计：P-X1 改为经 `item/tool/call` 的回答交回 60k token 结果、末尾暗号要模型复述，回显不作依据；第 2 期真账号第 11 项同样带暗号 |
| evidence #3 | 部分解决 | 设计对了，但 3.1 标「v2 探针同样做法」，探针是黑名单（`bridge-claude-v2.mjs:72-77`），白名单从没跑过 | 改标注：改为〔未测〕并写明探针的做法；P-C1、P-C2 用确切白名单跑。〔读〕核对了 `:72-77` 的正则 |
| evidence #4 | 部分解决 | 文字一次性调用已实测并计入上限；但压力测试没有一次性份额；FIFO 可能死锁；ChatGPT 一次性 thread 没设卸载延迟 | 改设计：6.4 加 10% 一次性调用和三个专项；死锁见 E9；卸载见 E8 |
| evidence #5 | 部分解决 | 显式迭代器有探针 E 支撑；立即收尾依赖 DSH 每次都 abort（P-D1）；压力测试没走包装层；6.2 有缺口 | 改设计：见 E2、E3 |
| evidence #6 | 部分解决 | 约 3 MB 只针对零回合 thread；带回合的单 thread 94–106 MB；一次性 thread 没设卸载延迟；浸泡只测零回合 | 改设计：数字加限定；进程级卸载延迟；第 2 期加带回合、完整工具表的浸泡后再定阈值（见 E8、E11） |
| evidence #9 | 部分解决 | 临时 thread 上 inject 加空 input 在 3.2 已标未测，但摘要第 3 条没写；1.2「种入保真」引的是持久 thread 加 `thread/resume` 的结果，桥不走这条路 | 改标注：摘要第 3 条和 1.2 都写明只在持久 thread 上实测；P-X1 加临时 thread 上的种入保真；P-X1 不成立时改用非临时 thread（仍不 resume），先报主人 |
| evidence #10 | 部分解决 | 种入证据已广；但「种入的 thinking 不进模型输入」探针里是 [inf]（`bridge-claude-v2.md` B(i)）；全是 haiku/low | 改标注并改设计：1.2、2.3 改为〔推断〕；生产模型见 E10。〔实测〕我读了 `out-ab.json`，结果「A=ALPHA-101 B=gamma C=GAMMA-303」、`resume_reason interrupted_turn` 属实 |
| evidence #15 | 未解决 | P-X4 只 5 次、没有阈值；5 次分不清 0% 和约 20%，唯一一次就重复了；要么定阈值和样本量，要么现在就定 ChatGPT 带 system/user 尾巴的 continue 改走重建 | 改设计：现在就定 ChatGPT 挂起时不 steer，尾巴里有 system/user 就重建（模型看到的顺序与 DSH 一致）；P-X4 改为 30 次、0 次重复才把 steer 当优化打开，不再是门槛 |

**新问题**

#### E1（必须改）CLI 在工具结果和用户消息之间写「No response requested.」

- **位置：** 2.5 表最后一列（重启、分叉、换模型、切回、带 user 尾巴的中途压缩都写「无」）；4.2 A/F/G/H；4.4；D1/D3；P-C1(c)。
- **问题：** 最常见的重建形状（S 以工具结果结尾、T 是用户消息）下，CLI 在两者之间写一条 DSH 从不记录的合成助手行。v2 说这些重建什么都不加，桥提示块也就不会出；D1/D3 没列；P-C1(c) 只找续跑话，会通过而漏掉它。
- **证据（评审）：** `verify/out-c.json`：种子 u1、a1、t1，不设续跑开关，设了暗号，推用户消息；store 追加 NRR、用户消息、回答「SEEN=OTTER-7731」；没有暗号词，所以没注入续跑话。SIGKILL 后和 A3 里也有同一行。模型看得到是推断，直接核对的那次（c2）被分类器挡了。
- **核对：** 成立。〔实测〕我读了 `out-c.json`：`appended` 依次是 assistant「No response requested.」、user、thinking、「SEEN=OTTER-7731」；`bridge-claude-v2.md` A3 行也写着同一行。
- **处置（改设计）：** 列入 D3（D1 不接受也躲不开：让用户发一句话正好是这个形状）；2.5 表最后一列改为逐行标「续跑话 / NRR / 无」；4.3 新写一节说明两种原生行；4.4 的桥提示块覆盖 NRR；P-C1(c) 改为逐行比对 CLI 追加的行与种子、用暗号核对 NRR 是否进了模型输入，并试一种可能躲开它的种法（T 的文字和最后的 tool_result 放在同一个 user 行）。

#### E2（必须改）压力测试不走 DSH 的包装层

- **问题：** 设计要防的失败只在包装层后面出现：包装层停在 `await iterator.next()` 上、原生又安静时，外层的 `return()` 进不到桥。按 v2 写法测试会通过，而桥在 DSH 里照样会卡。还缺两类：下一条的中止窗口和一次性调用。
- **证据（评审）：** `llm/llm/src/index.ts:1111-1136`〔读〕；`bridge-claude-v2.md:135-137`〔实测〕：同形状的包装层后只 `return()` 要等下一个原生事件（2 s），`return()` 加 abort 立即结束。
- **核对：** 成立。〔读〕`llm/index.ts:1111-1136`：`await iterator.next()` 不与 signal 赛跑，`iterator.return()` 只在 `finally` 且未完成时调。
- **处置（改设计）：** 6.4 改为经安装版 DSH 的 llm `stream()` 跑，桥作为已注册适配器；直接调迭代器只算单元测试；加「只 return、不 abort、原生沉默」用例并断言在停滞计时加 1 s 内收尾；加「已中止的 signal」「采样完但 finish 没取走」「卡死子进程」用例和 10% 一次性调用；第 1 期离线验证第 3 项同步改。

#### E3（应改）6.2 草图的三个缺口

- **问题：** (a) `return()` 或 abort 落在原生已采样完（`suspended`，finish 还在信箱）而 DSH 还没取 finish 时，草图什么都不做：原生挂着 DSH 不知道的调用，210 MB 进程留到下一请求或 30 分钟回收。(b) 对已中止的 signal 加监听永远不会触发，草图不查 `signal.aborted`。(c) `return()` 无限期等 `interruptAndKill`，卡死的子进程会卡住 DSH 包装层的 `finally`。
- **核对：** 成立。〔读〕v2 草图第三步只在 `finishYielded` 或 `streaming` 时动作；(b) 是 EventTarget 的标准行为（读，没在这里跑）。
- **处置（改设计）：** 6.2 改为：进来先查 `signal.aborted`，已中止就不起任何原生工作；除 done 之外的任何结束，无论状态，一律 `killNative`（作废 pending、中断、关闭）；收尾每步有时限（缺省 5 s），子进程超时不退就 SIGKILL 并上报；三种情形都进 6.4。

#### E4（应改）`stop_reason:'refusal'` 没映射

- **问题：** 出现 refusal 时，CLI 写一条 `isMeta`「Your response above was stopped by a safety classifier…」并在同一次运行里再采样，然后写一条不经流式文本块的合成助手「API Error: … can't help with this」，`result` 却是 `success`。按 v2 会把两次采样和模型看得到的 meta 文字并成一步，或者以错误的码 `EMPTY_RESPONSE` 结束。
- **证据（评审）：** `verify/out-c2.json`：1421 ms 第一次 refusal，2329 ms 第二次 `message_start`，2333 ms 第二次 refusal，`result success`、`num_turns 2`。
- **核对：** 成立。〔实测〕我读了 `out-c2.json` 的事件和追加行，与评审一致；那次被拒的原因是 `[reasoning_extraction]`（提示要模型逐字复述上一条助手消息）。〔读〕DSH 有 `CONTENT_REFUSED` 码（`llm/llm/src/error.ts`），finish 种类有 `error`（`types.ts:163-169`）。
- **处置（改设计）：** 3.1 映射表加一行：第一次见到 refusal 就停止转发、中断、`dead`，以 `finish {kind:'error', failure:{code:'CONTENT_REFUSED'}}` 结束，绝不转发 CLI 的重试采样；5.1 Claude 表加一行；离线失败映射测试覆盖。

#### E5（应改）max_tokens 时挂着的调用标了实测

- **问题：** F3 里假工具 1066 ms 就答了，早于 1336 ms 的 `message_stop`。没观察到的有两件：`message_stop` 时调用仍挂着 CLI 怎么做；长时间挂起后续跑是否干净。
- **核对：** 成立。〔实测〕我读了 `v2-maxtok.json`：`tool-call-arrived` 和 `tool-call-answered` 都在 1066 ms，`message_stop` 在 1336 ms，1344 ms CLI 自己开始下一次采样。
- **处置（改标注）：** 3.1 那一行改为〔推断〕并写明原因；新增 P-C1(g)：`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 设小，第一个调用在 `message_stop` 后再挂约 10 s，记录回答前 CLI 发了什么。

#### E6（应改）缩小窗口的门槛验证不了频率

- **问题：** P-D1 把窗口压到 100k，阈值 34464、保留尾部 16000，摘要后历史约 2 万，10 KB 结果时按构造约每 5 步越线一次；场景 7 也缩窗口，「5 步以内就停」要么必然触发，要么没有意义。
- **证据（评审）：** `dsh-step-loop.md:75-78` 和算术。
- **核对：** 成立（算术）。与 S1、S7 是同一处。
- **处置（改设计）：** P-D1 主测用 200000、10/30/50 KB 各 150 步并逐次越线记录；场景 7 改为真实窗口、30 KB、80 步；停止条件按越线计。

#### E7（应改）启动自检测错了信号，ChatGPT 没有停滞计时

- **问题：** 自检看的是 inject 的 `rawResponseItem/completed` 回显，设计依赖的是 `rawResponse/completed`，前者通过不代表后者在；万一后者不来，工具步就挂住。停滞计时只写在 Claude 表里。
- **证据（评审）：** `bridge-codex-v2.md:124` 对照 `:29,80-81`。
- **核对：** 成立。〔实测〕读了这几行：回显是 `rawResponseItem/completed`；结束信号是每次上游完成才发的 `rawResponse/completed`（schema 注释「Internal-only notification containing the exact usage from one upstream Responses API completion」），零成本证明不了。
- **处置（改设计）：** 3.2 写明自检只证明 raw 事件开着；加运行时守卫（首个调用后 2 s 没有 `rawResponse/completed` → `UNKNOWN`、`dead`、本进程停跑工具回合、报告主人）和 5 分钟停滞计时；5.1 ChatGPT 表加两行；守卫在真账号验证里触发过是第 2 期停止条件。

#### E8（应改）一次性 thread 不卸载；回收规则会饿死

- **问题：** 一次性 `thread/start` 没设卸载延迟，unsubscribe 后仍加载，推着进程走向 64 的上限；回收又会把进程上所有会话丢回 `none`，各自要一次不走缓存的重建；「没有进行中的回合」才回收，并发时可能永远等不到。
- **证据（评审）：** `bridge-codex-v2.md:167-172`。
- **核对：** 成立。〔实测〕读了这几行：默认 unsubscribe 30 s 后 20/20 仍加载；进程级 `-c` 或逐 thread `config` 都能卸载。
- **处置（改设计）：** 改为进程级 `-c thread_unload_delay_secs=60`，覆盖一次性 thread；回收改为排空：旧进程不再开新 thread，回合各自结束后会话变 `none`，最后一个 thread 卸载后关掉。

#### E9（应改）硬上限下一次性摘要与挂起会话互相等

- **问题：** 摘要在两步之间来，此时主会话挂起并占着名额；挂起和流式的会话占满 16 时，摘要在 FIFO 里等，而那些会话要等 DSH 做完摘要才能往下走。
- **核对：** 成立（推断，与 S4 同源）。
- **处置（改设计）：** 与 S4 合并处理：一次性调用到硬上限时先挤不受保护的会话。若全部名额都被受保护的会话占着，仍可能互相等，所以再加两条：摘要一次性调用到硬上限时直接关掉它所服务的那个会话的原生（摘要成功后那个会话本来就要重建，不多花什么）；其它一次性调用排队最多 2 分钟，仍无名额就挤掉它所服务的会话（代价一次 J 类重建）。6.4 加「硬上限被挂起会话占满时来一个摘要」专项。

#### E10（应改）Claude 证据全是 haiku/low

- **问题：** 种入不带 thinking、C-resume、注入的 meta 文字、max_tokens，全在 haiku/low 上观察；生产会用 sonnet、opus 加自适应 thinking，API 对「没有 thinking 块的助手 tool_use」的校验可能因模型而异。
- **证据（评审）：** `bridge-claude-v2.md:7`；v2 第 7 节「haiku/low」。
- **核对：** 成立。〔实测〕探针报告第 7 行写着全部 18 次采样都是 haiku。
- **处置（改设计）：** 新增 P-C1(f)：sonnet、opus 用 DSH 缺省档位各跑一次 C-resume、一次「种子以工具结果结尾 + 用户消息」、一次 31 行种入；真账号第 1、7 项另在生产模型上跑；P-C1(f) 不过是第 1 期停止条件。

#### E11（备注）「每 thread 约 3 MB」需要限定

- **核对：** 成立。〔实测〕`bridge-codex-v2.md` D 节：零回合 1 thread 90 MB，1–4 个短回合后 94–106 MB。
- **处置（改标注）：** 摘要第 9 条、1.2、6.1 都限定为「零回合空闲 thread」；64 个和 400 MB 标为暂定，第 2 期带回合、完整工具表的浸泡后再定。

#### E12（备注）P-C1(b) 的风险比写的小

- **证据（评审）：** `v2-cresume-auto-*.json` 4/4 次 `system/init` 先报 connected（567–708 ms），2–3 ms 后才 requesting；`verify/out-ab.json` 续跑采样调成了 DSH 工具。
- **核对：** 成立。〔实测〕我从这 5 个日志里取了时间：init 591/708/567/572/584 ms，requesting 594/710/570/575/587 ms；`out-ab.json` 2099 ms 有工具调用。
- **处置（改标注）：** 3.1 风险段引用这些证据并说明都是黑名单环境、haiku、次数少；P-C1(b) 保留，白名单环境下重复 5 次。

#### E13（备注）模型会读账号邮箱提醒并就此推理

- **核对：** 成立。〔实测〕`out-ab.json` 的思考里有「the user email note is just a reminder that doesn't ask for any action」，`v2-cresume-auto-unsigned.json` 里有「The email reminder is just context」。
- **处置（改设计）：** D3 明写「模型会读到并就此推理」。

## 修订者的小结

- **没有整条驳回的意见。** 部分不采纳一处：S4 建议硬上限时以 `RATE_LIMIT` 失败，改用 `SERVER`，理由是 `RATE_LIMIT` 不在本路由的重试名单里。
- **两条评审之间的建议有冲突，已合并：** S4 说一次性调用只排队、不触发挤掉；E9 说一次性调用入场时要挤掉别的会话。v3 的做法是：软上限时不挤；硬上限时先挤不受保护的会话；摘要调用直接让它所服务的会话让出名额；其它一次性调用排队有上限，到点后同样让它所服务的会话让出名额。
- **新增主人决定 D6**（大结果按原样投递还是预先裁剪），因为 S1 改变了 D1 的分量。
- **仍挡在第 1 期前的，** 都是第 0 步要跑的探针和主人的决定，见 v3 第 7 节「第 1 期开工的条件」和第 10 节。
