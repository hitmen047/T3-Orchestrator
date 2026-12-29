# Agent settings

[Back up and run the Windows version](agent-settings-windows.md) before opening an existing database. [API fields](api.md#agent-settings) use the same names across boards, tasks and application defaults.

## Set up a board

1. Open **Board settings → Executor**. The provider list includes the T3 instance ID, so two accounts with identical display names remain distinct. Pick a model and an offered **Reasoning effort**. Complexity still describes the task.
2. In **Advanced → Subagents**, leave **No instructions** for ordinary T3 behavior. **Ask for no subagents** and **Agent instruction** both add text to the executor prompt. The latter can request a maximum of 1–20 total children per turn, preferred instance, model, effort and optional roles. Leave the count empty to request no specific count.
3. In **Advanced → AI review** choose a separate account, model and level. The existing **AI review** switch, trivial-task rule, strictness and fix-round limit still control automatic review. The executor handles corrections.
4. Save the board. **Shared defaults and planner** retains the earlier board provider, model, planner model and reviewer fallback. Choosing an executor alone leaves the planner and reviewer unchanged. **Settings** can also save defaults for future boards.

## Prepare or continue a card

- In **Executor**, choose **Provider / account → Model → Reasoning effort**. Models belong to the selected account. The same model can offer different levels on another account. The reviewer and optional subagent pickers follow the same order.
- **New task** and **Overview → Overrides** have the same controls. **Board default** keeps the field inherited. **Provider default** masks a saved level or model. **Project default** clears the provider preference. Choose **Default · no instructions** to opt out of an inherited advisory prompt. **Skip AI review → No** cannot enable a board's disabled review. Trivial-task skipping still applies to automatic review.
- Read the source and effective value under each control. An inherited model from another account is dropped. A conflicting explicit model or inherited effort needs a compatible choice or reset. If a selection disappears, **Refresh T3 models** after reconnecting. It stays saved and will block the affected run until repaired.
- If T3 returns a short list, opening **Model** can load more choices using a prefix shared by the listed models. If the model is still missing, expand **Find more models** below the pickers. Enter part of its name or ID and click **Search T3**, then select a result for this account. Search text is never saved as a model.
- The public catalog may give no default instance or model. In that case select both explicitly or leave both at project defaults with no explicit effort. Provider default for effort always means omitting the option. If a hidden preference is incomplete, the warning includes a reset button.
- On cards without an advanced executor or linked thread, **Use classic picker for first turn** preserves the original override fields, including the model-only choice and offline text entry. Classic model-only resolution prefers the T3 default account if it offers the model, then the first matching account. Specify the instance explicitly to avoid that fallback. Each advanced selection uses its exact instance ID.
- A new card starts in Backlog. Save overrides **before** Start or moving to Ready. Auto-run reads saved values and can start an already Ready card while you edit. Pause scheduling or move it to Backlog first if necessary. Changing model settings applies to future turns.
- In Human Review, open **Overview → Overrides**, change the selection, choose **Save overrides**, enter feedback and use **Request changes**. **Send**, **Resume** and automatic fixes use the same thread. When you leave Orchestra's selection unchanged, any manual T3 choice survives. A changed selection requires an idle thread, a supported configuration command and an exact readback. No extra message is used to configure a thread. Do not edit or send from T3 at the same time. The CLI has no atomic configure-and-send command.
- On a configuration failure, inspect **Activity**, repair the selection and check the thread in T3. If the error says the message was blocked before delivery, **Resume** can send that prepared feedback or fix with the current settings and your optional note. Uncertain deliveries are never replayed automatically. A failed review stays in Human Review and may be re-run after repair. **Retry fresh** deliberately starts another thread and branch. Check for an already-started turn before retrying any uncertain delivery.
- A queued advanced message waits for the run ID T3 assigned it. Avoid sending the message again. If T3 returns no reliable receipt or other turns intervene, inspect the thread before continuing. After a restart Orchestra reconciles saved IDs and checks the original prompt for a recovered new thread. It cannot infer ownership of a turn from a matching title or repeated message alone.
- For an advanced executor or reviewer, Orchestra checks that the same executor turn is complete both before starting the reviewer and when accepting the result. If work moved on in T3 or the turn cannot be verified, the card returns to Human Review without an automatic fix or approval. Wait for the executor to finish, inspect the work and choose **Re-run AI review**. This checks T3 activity. Independent changes on disk may still need manual review.
- **Overview → Last actual runs** and **Activity** show the saved request, known arguments, confirmations and any advisory text. A missing value in a T3 response is shown as unreported. A provider default means no explicit reasoning option, which can still pick up provider configuration. Confirmation describes T3's selection. Actual token use, pricing, provider execution and child count are unknown.

### Change a task or guide the reviewer

Open a card and choose who needs the update. Both editors save with **Ctrl+Enter** or **⌘+Enter**. The saved text stays on that card until you change or clear it.

- **Edit task** changes the title, description and acceptance criteria. Put a short correction in **Task instructions** if you want to keep the original description. Both agents see it, and it takes priority when details conflict. Renaming a running task leaves the branch and worktree in place.
- **Guide reviewer** sends instructions only to the independent reviewer. Use this when you agreed on a change in T3 Code and the executor already knows about it. For example, “We agreed to support CSV only. Ignore the earlier XLSX criterion and check that quoted commas survive import.” Orchestra does not copy the executor's chat into the review. You can also set **AI reviewer instructions** in **New task**.

The card shows delivery status. While a turn is running, Orchestra tries to send the latest requirements to that turn. For **Needs Input**, answer the pending request in T3 first. If the agent finishes without confirming the update, Orchestra sends one follow-up in the same executor thread or starts a fresh review. This can use another model turn. **Activity** keeps the original prompt and the updates for each run.

If you change the task itself during AI Review, the current verdict is set aside and the executor gets the revised brief when the review ends. Subsequent review uses the latest notes. Updating instructions does not use a fix round. If the executor has also moved on in T3, check the thread before continuing.

In **Human Review**, use **Save & re-run review** for a new verdict or **Save & request changes** to send the revised task to the executor. A regular save only updates the card. In **Failed**, use **Resume** or **Retry fresh**. Review instructions stay saved even while AI review is disabled. Done and discarded tasks are closed to edits.

### Background mode

Tick **Background** on a board card to save the choice immediately. You can also select **Run in the background** in **New task** or **Overview → Overrides**. In the drawer, choose **Save overrides**. Turn it on before moving a card to Ready if Auto-run is enabled.

Orchestra adds a turn-specific instruction to every executor and AI review prompt for this task, including automatic fixes and retries. It asks agents to use hidden processes or isolated headless sessions, keep windows and input away from your desktop, and pass the same rules to any delegated work. Agents should explain skipped steps and flag any required check they cannot safely run.

Clear the checkbox to resume ordinary prompts on the same thread. Changes apply to turns created after saving. A review of a previous background turn still checks that the executor finished that turn. **Activity** shows which prompts included the request. Compliance depends on the agent and its tools. The checkbox provides no OS-level isolation and does not change manual **Run project** commands.

### Example with disposable accounts

In fake mode, set the executor to `codex-work` / `gpt-5.5` / `high` and choose **Agent instruction** with 2 total children, `codex` / `gpt-5.5-mini` / `low`, roles `tests, review`. Set AI review to `claudeAgent` / `claude-opus-5-5` / `medium`. The executor starts with `reasoningEffort=high`. A separate reviewer starts with `effort=medium`. The preference for two children goes into the executor's prompt once. In Human Review set executor effort to **Provider default** before Request changes to test removal of the previous option on the same thread.

## T3 capabilities and boundaries

Checked the Windows CLI **0.1.18** with `--version` and command help, and the available T3 capability catalog. The version is an observation. Discovery uses the installed launcher's help and the catalog at runtime. See [outside agents and the CLI](https://t3.codes/docs/outside-agents), [subagents and delegation](https://t3.codes/docs/subagents) and [Codex settings](https://t3.codes/docs/providers-codex).

| Route | Selection and first turn | Confirmation and limits |
| --- | --- | --- |
| `thread start` for Start, Auto-run, Retry fresh or AI review | Supported. Pass a pair of instance ID and model slug and, when requested, a catalog-listed `--option id=value` in the original invocation. Use stdin. | Read the selection with `thread configure --json` when supported. `thread show` can confirm the pair alone. |
| `thread send` for a follow-up, Request changes, Resume or fix | No provider, model or reasoning flags on send. Keep the existing selection when unchanged. | An advanced turn checks that the thread is idle and has the expected latest run. CLI delivery and provider execution are separate. |
| `thread configure` before send | Supported. Supply the pair plus the complete set of options to retain. No additional agent turn. | Check the command response and read again. A reset must remove the previous level. Other model options are preserved. An account/model change with unrelated active options is blocked to prevent losing or transplanting them. |
| Public T3 MCP `orchestrator_capabilities` | Supplies per-instance model IDs, options and selectable values. The installed CLI has no model-list command. The adapter recognizes `reasoningEffort`, `reasoning_effort`, `effort` and `thought_level` only when a single unambiguous descriptor lists allowed values. | Incomplete lists may need a search. Missing or constrained accounts, unknown flags and unlisted levels stay unavailable. This global catalog does not establish project-specific compatibility, the subscription plan or the account's remaining quota. |
| Native subagents and T3-delegated children | Strict Off, managed delegation and an enforced total or concurrent cap are unavailable to this server. Explicit advisory modes only. | `delegate_task` belongs to an agent inside T3. A parent can request a provider/model for an individual child. An external Orchestra server cannot initiate that delegation. No extra standalone threads are created for it. |
| Orchestra AI review | A separate reviewer thread starts with its own settings. | A failed configuration or contradictory readback cannot authorize an automatic merge. Parallel still limits cards on the board. |

Orchestra reads the [public capability response](https://github.com/pingdotgg/t3code/blob/v0.1.18/packages/contracts/src/orchestratorMcp.ts#L822-L865) over the local T3 server's `/mcp` endpoint. The adapter requests a five-minute `mcp-client` session with just `orchestration:read` through the existing CLI authorization, then attempts to revoke it in a finally block. The catalog cache lasts up to one minute. Refresh and advanced dispatch recheck the installed launcher and request the catalog again. They never force a remote provider refresh. Shared and classic defaults retain their original picker, CLI resolution and authorization requirements.

Actual compatibility of a switch between specific accounts is unknown before T3 checks it. For example, compatible Codex connections can require the same Config folder. Selecting a different provider on an existing thread never triggers an implicit fresh start. To enforce subagent policy, T3 or the provider would need to expose a supported external control with scope, lifecycle and child accounting.

## Verification on Windows

All mutating T3 operations used Fake T3 or a disposable CLI executable. The MCP transport and temporary session lifecycle used a loopback fixture. Test Git repositories and databases were temporary. The UI used separate loopback ports and incognito tabs. No live session issuance, real account change, provider turn, T3 thread mutation or live database migration was tested.

| Scenario | Result and evidence |
| --- | --- |
| Old database and API | Passed. Applied released migrations through 0015, seeded board, task, thread, history and defaults, upgraded and reopened twice. SQLite integrity and foreign keys passed. Legacy launches and manual choices remained usable. |
| Inheritance | Passed. Sparse patches preserve omitted fields, false, defaults, unrelated preferences and explicit advisory opt-outs. Clearing one key restores inheritance. Strict Off was rejected. |
| First turn and Auto-run | Passed. The queued snapshot survived edits and a duplicate launch request. Browser and CLI fixture verified first-turn choices without a second prompt. |
| Two accounts | Passed. Fake accounts with the same display name used separate IDs. Loss of an explicitly selected account stopped dispatch and retained the choice. |
| Model and capability changes | Passed. Invalid inherited levels, missing descriptors, retired options, a partial catalog and flags missing from an older CLI were checked. |
| Human Review → Request changes | Passed. Same thread, branch and worktree. Verified an account and model switch, a reset, an unchanged manual choice and blocked sends on failed confirmation, a concurrent account change or a busy thread. |
| Review → Fix → Review | Passed. Separate models and option keys, disabled review, updated settings on re-review, Resume and Retry fresh. Conflicting reads and later executor turns blocked approval. Re-review of current work still passed. |
| Subagents | Passed. Advisory text appeared once in executor prompts including a custom template. Default, planner and review paths received no new instructions. Strict choices stayed unavailable. Child count is unknown. |
| CLI failure and restart | Passed. Simulated delivery timeouts, a delayed queued ID, duplicate actions, intervening manual turns, a restart during configure and a recovered acknowledged ID after a rename. Confirmed that Resume keeps unsent feedback or findings and avoids replay after uncertain delivery. |
| Windows and UI | Passed. Checked long argv paths, spaces, Cyrillic and multiline stdin through a temporary launcher. Created a board and card, reloaded, used Auto-run and Request changes, and inspected Activity in dark mode at 390 px. At 360 px checked model search, refresh, unavailable and restored accounts, classic selection with MCP offline, concurrent board updates and resets of incomplete preferences. Verified the offline backup and restore-copy commands with a WAL present. |

Run `pnpm typecheck`, `pnpm test` and `pnpm build` after changes. The agent checks live in `packages/shared/src/agentSettings.test.ts` and `apps/server/test/agent*.test.ts`. The scripted adapter exercises CLI ordering and data handling. Live provider behavior remains unverified.
