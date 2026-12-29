# Agent settings

[Back up and run the Windows version](agent-settings-windows.md) before opening an existing database. [API fields](api.md#agent-settings) use the same names across boards, tasks and application defaults.

## Set up a board

1. Open **Board settings → Executor**. The provider list includes the T3 instance ID, so two accounts with identical display names remain distinct. Pick a model and an offered **Reasoning effort**. Complexity still describes the task.
2. In **Advanced → Subagents**, leave **No instructions** for ordinary T3 behavior. **Ask for no subagents** and **Agent instruction** both add text to the executor prompt. The latter can request a maximum of 1–20 total children per turn, preferred instance, model, effort and optional roles. Leave the count empty to request no specific count.
3. In **Advanced → AI review** choose a separate account, model and level. The existing **AI review** switch, trivial-task rule, strictness and fix-round limit still control automatic review. The executor handles corrections.
4. Save the board. **Shared defaults and planner** retains the earlier board provider, model, planner model and reviewer fallback. Choosing an executor alone leaves the planner and reviewer unchanged. **Settings** can also save defaults for future boards.

## Prepare or continue a card

- **New task** and **Overview → Overrides** have the same controls. **Board default** keeps the field inherited. **Provider default** masks a saved level or model. **Project default** clears the provider preference. Choose **Default · no instructions** to opt out of an inherited advisory prompt. **Skip AI review → No** cannot enable a board's disabled review. Trivial-task skipping still applies to automatic review.
- Read the source and effective value under each control. An inherited model from another account is dropped. A conflicting explicit model or inherited effort needs a compatible choice or reset. If a selection disappears, **Refresh T3 models** after reconnecting. It stays saved and will block the affected run until repaired.
- A new card starts in Backlog. Save overrides **before** Start or moving to Ready. Auto-run reads saved values and can start an already Ready card while you edit. Pause scheduling or move it to Backlog first if necessary. Edits cannot restart an active turn.
- In Human Review, open **Overview → Overrides**, change the selection, choose **Save overrides**, enter feedback and use **Request changes**. **Send**, **Resume** and automatic fixes use the same thread. When you leave Orchestra's selection unchanged, any manual T3 choice survives. A changed selection requires an idle thread, a supported configuration command and an exact readback. No extra message is used to configure a thread. Do not edit or send from T3 at the same time. The CLI has no atomic configure-and-send command.
- On a configuration failure, inspect **Activity**, repair the selection, check the thread in T3 and then Resume or Send. A failed review stays in Human Review and may be re-run after repair. **Retry fresh** deliberately starts another thread and branch. Check for an already-started turn before retrying any uncertain delivery.
- **Overview → Last actual runs** and **Activity** show the saved request, known arguments, confirmations and any advisory text. A missing value in a T3 response is shown as unreported. A provider default means no explicit reasoning option, which can still pick up provider configuration. Confirmation describes T3's selection. Actual token use, pricing, provider execution and child count are unknown.

### Example with disposable accounts

In fake mode, set the executor to `codex-work` / `gpt-5.5` / `high` and choose **Agent instruction** with 2 total children, `codex` / `gpt-5.5-mini` / `low`, roles `tests, review`. Set AI review to `claudeAgent` / `claude-opus-5-5` / `medium`. The executor starts with `reasoningEffort=high`. A separate reviewer starts with `effort=medium`. The preference for two children goes into the executor's prompt once. In Human Review set executor effort to **Provider default** before Request changes to test removal of the previous option on the same thread.

## T3 capabilities and boundaries

Checked the Windows CLI **0.1.18** with `--version` and command help, and the available T3 capability catalog. The version is an observation. Discovery uses the installed launcher's help and the catalog at runtime. See [outside agents and the CLI](https://t3.codes/docs/outside-agents), [subagents and delegation](https://t3.codes/docs/subagents) and [Codex settings](https://t3.codes/docs/providers-codex).

| Route | Selection and first turn | Confirmation and limits |
| --- | --- | --- |
| `thread start` for Start, Auto-run, Retry fresh or AI review | Supported. Pass a pair of instance ID and model slug and, when requested, a catalog-listed `--option id=value` in the original invocation. Use stdin. | Read the selection with `thread configure --json` when supported. `thread show` can confirm the pair alone. |
| `thread send` for a follow-up, Request changes, Resume or fix | No provider, model or reasoning flags on send. Keep the existing selection when unchanged. | An advanced turn checks that the thread is idle and has the expected latest run. CLI delivery and provider execution are separate. |
| `thread configure` before send | Supported. Supply the pair plus the complete set of options to retain. No additional agent turn. | Check the command response and read again. A reset must remove the previous level. Other model options are preserved. An account/model change with unrelated active options is blocked to prevent losing or transplanting them. |
| Existing T3 model catalog | Supplies instance-specific models and reasoning descriptors when present. The installed CLI has no model-list command. A missing flag, level or descriptor stays unavailable. | No additional authorization flow. The upstream Orchestra catalog adapter is a dependency. Changes to its source format may require an adapter update. |
| Native subagents and T3-delegated children | Strict Off, managed delegation and an enforced total or concurrent cap are unavailable to this server. Explicit advisory modes only. | `delegate_task` belongs to an agent inside T3. A parent can request a provider/model for an individual child. An external Orchestra server cannot initiate that delegation. No extra standalone threads are created for it. |
| Orchestra AI review | A separate reviewer thread starts with its own settings. | A failed configuration or contradictory readback cannot authorize an automatic merge. Parallel still limits cards on the board. |

Actual compatibility of a switch between specific accounts is unknown before T3 checks it. For example, compatible Codex connections can require the same Config folder. Selecting a different provider on an existing thread never triggers an implicit fresh start. To enforce subagent policy, T3 or the provider would need to expose a supported external control with scope, lifecycle and child accounting.

## Verification on Windows

All mutating operations used Fake T3 or a disposable CLI executable. Git repositories and databases were temporary. The UI used a separate loopback port and an incognito tab. No real account change, provider turn, T3 thread mutation or live database migration was tested.

| Scenario | Result and evidence |
| --- | --- |
| Old database and API | Passed. Applied released migrations through 0015, seeded board, task, thread, history and defaults, upgraded and reopened twice. SQLite integrity and foreign keys passed. Legacy launches and manual choices remained usable. |
| Inheritance | Passed. Sparse patches preserve omitted fields, false, defaults, unrelated preferences and explicit advisory opt-outs. Clearing one key restores inheritance. Strict Off was rejected. |
| First turn and Auto-run | Passed. The queued snapshot survived edits and a duplicate launch request. Browser and CLI fixture verified first-turn choices without a second prompt. |
| Two accounts | Passed. Fake accounts with the same display name used separate IDs. Loss of an explicitly selected account stopped dispatch and retained the choice. |
| Model and capability changes | Passed. Invalid inherited levels, missing descriptors, retired options, a partial catalog and flags missing from an older CLI were checked. |
| Human Review → Request changes | Passed. Same thread, branch and worktree. Verified a reset, an unchanged manual choice and blocked sends on failed confirmation or busy threads. |
| Review → Fix → Review | Passed. Separate models and option keys, disabled review, updated settings on re-review, Resume and Retry fresh. Failed or mismatched reviews stayed unapproved. |
| Subagents | Passed. Advisory text appeared once in executor prompts including a custom template. Default, planner and review paths received no new instructions. Strict choices stayed unavailable. Child count is unknown. |
| CLI failure and restart | Passed. Simulated delivery timeouts, duplicate actions, a restart during configure and a recovered acknowledged ID after a rename. No blind retries or incorrect completion. |
| Windows and UI | Passed. Checked a long path argument, spaces, Cyrillic and multiline stdin through a temporary launcher. Created a board and card, reloaded, used Auto-run and Request changes, and inspected Activity in dark mode at 390 px width. Verified the offline backup and restore-copy commands with a WAL present. |

Run `pnpm typecheck`, `pnpm test` and `pnpm build` after changes. The agent checks live in `packages/shared/src/agentSettings.test.ts` and `apps/server/test/agent*.test.ts`. The scripted adapter exercises CLI ordering and data handling. Live provider behavior remains unverified.
