# Strict subagents with stock T3 Code

**Strict** gives Orchestra control over which helpers it launches for an executor or AI reviewer. Each stage has its own shield, on/off switch, list and limit. The default remains [ordinary T3 behavior](agent-settings.md).

| Shield | Subagents | What happens |
| --- | --- | --- |
| Off | No instructions | T3 and the provider decide. |
| Off | On / Ask to work alone | The parent receives a preference in its prompt. Orchestra cannot enforce it. |
| On | On | The parent can delegate only to an allowed account, model and reasoning level. |
| On | Off | The parent runs alone. The saved choices remain available. |

Strict stages can inspect the committed diff and read tracked UTF-8 files. Execution can also create, edit and delete files in a clean, dedicated Git worktree. Orchestra commits successful edits to the task branch. A strict reviewer and its helpers have read-only access. **There is no terminal, build runner, browser, network tool or MCP access for the model.** Plan to verify builds and tests separately.

## Connect Orchestra to T3 Code

1. Run `pnpm build` in the Orchestra checkout. This builds the app and `apps/server/dist/acp.js`. Start Orchestra with `pnpm start` or use `pnpm dev` after building the server. Keep both Orchestra and T3 Code running on the same computer. Do not use `dev:try` for subscription runs.
2. In **New task**, press **Strict** by **Worker subagents**. Expand **Connect Orchestra to T3 Code**. Copy the two paths.
3. In T3 Code, open **Settings → Providers → Add provider → Set up manually → Run a local command**. Name it **Orchestra Strict**. Use the displayed Node executable as **Command** and the complete path to `acp.js` as **one argument**, without adding quotes. Leave the ordinary project default unchanged.
4. Wait for model discovery, then click **Refresh T3 models** in Orchestra. The provider should advertise `orchestra-strict-v1`. The card shows its T3 instance ID. This instance carries the request. Choose actual model subscriptions in the card's account pickers.
5. Choose **Provider / account → Model → Reasoning effort** for the executor. Strict requires a concrete main account and model. Enable workers, choose their accounts, and use **+ Add worker** for other eligible combinations. Choose **Auto · orchestrator** on a row to let the parent pick a model and effort for each subtask within that account.
6. For independent review, enable the board's **AI review**, press **Strict** by **Reviewer subagents** and select the main reviewer in **AI review**. Add helpers with **+ Add reviewer** or leave its switch off to block all reviewer delegation. Trivial-task and skip-review rules still apply. Save the card before starting it.

For example, allow a fixed worker on a work subscription and an Auto worker on a personal subscription. Enable the review shield and leave reviewer helpers off. The executor can use either worker for implementation and fixes. Only the separate AI reviewer can give the review verdict, and it must work alone.

Use **Board settings** for shared choices or **Overview → Overrides** to change later turns on one card. Changes cannot widen an active turn. On a linked thread, entering or leaving Strict requires a compatible provider switch in T3. If T3 refuses, Orchestra stops before sending the next request. Check the thread and branch before starting any fresh attempt.

## Accounts

Orchestra recognizes local Codex and Claude Code subscription CLIs in standard locations. On Windows it checks `~/.local/bin` for the native executables and `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`. It uses the default profile for the default instance or the local profile T3 reports under your user or T3 directory. For a separate Codex login the **Account folder** takes priority over the shared **Config folder**. The dispatcher ignores provider-supplied executable paths, extra arguments and environment variables.

For another installation path, or to narrow the model list even for Auto, place `strict-agents.json` in the Orchestra data directory (`%APPDATA%\t3orchestra` by default on Windows, or `T3ORCHESTRA_HOME`). This optional file **replaces automatic selection**. Include every allowed main and helper subscription. Copy the ACP instance ID from the card and the other IDs from **Provider / account**. Use your own absolute paths and model IDs from T3.

```json
{
  "provider": "your-local-acp-instance",
  "accounts": [
    {
      "provider": "codex",
      "driver": "codex",
      "binary": "C:/Tools/Codex/codex.exe",
      "home": "C:/Users/you/.codex",
      "models": ["gpt-6.3-astra", "gpt-6.2-sol"]
    },
    {
      "provider": "codex-work",
      "driver": "codex",
      "binary": "C:/Tools/Codex/codex.exe",
      "home": "D:/Profiles/codex-work",
      "email": "you@example.org",
      "models": ["gpt-6.3-astra"]
    }
  ]
}
```

- Use `codex` or `claudeAgent` as the driver. Use the directory containing the CLI's existing login. The optional `email` and `workspace` fields pin the email and workspace or organization **name** in addition to the checks against T3. Never put keys, tokens or passwords in this file. Keep the file and executables outside task worktrees.
- The eligible list is the intersection of the local binding, visible models in T3 and its current capability catalog. Explicit model IDs are required. Built-in automatic aliases and OpenCode variants are excluded. The selected CLI must confirm the expected login, isolation, model and any explicit effort before receiving task text. Codex also requires the ChatGPT workspace ID that T3 reports.
- Codex requires an app-server supporting isolated dynamic tools. Claude Code requires the restricted, tool-free subscription protocol and model-fallback controls. Unsupported CLI versions, missing account metadata and managed settings that prevent isolation stop the run. There is no automatic retry on another account or another model.
- Refresh the model list after editing the file. An invalid file blocks Strict stages. Ordinary stages can still run. To restore automatic account discovery, move the file out of the data directory and refresh.

## What the dispatcher enforces

Use **Edit task** or **Guide reviewer** on the card during Strict runs. The dispatcher includes the latest correction in the next request for that role, including requests to its helpers. It discards an action returned for superseded instructions before applying it. An edit during finalization can still require a follow-up. The single-use T3 reference stays unchanged.

- One T3 thread carries a single-use reference for each strict turn. The adapter only accepts the current card, thread, turn, provider, model and working directory. The card keeps the original prompt. The T3 thread shows the reference and final response. Send follow-ups through Orchestra.
- The parent receives numbered choices for its stage. Only an in-range choice can start a helper. Auto expands to concrete models of the selected account with the available reasoning levels. A fixed row cannot change provider, model or effort. An omitted effort uses that provider's default. An enabled list allows delegation without requiring it.
- The default limit is **3 helpers per turn**, adjustable from 1 to 20. Each helper runs to completion before the next. Helpers cannot delegate. A whole turn has a budget of 80 model requests, including file operations and helper steps. Each step opens an isolated CLI session and can consume subscription quota.
- **Activity** and **Last actual runs** show the requested selection, T3 transport and Orchestra's call history. A rejected choice or a changed login stops the run. A missing, edited or unrelated T3 response cannot authorize approval or automatic fixes. A failed review returns to Human Review.
- Changes stay in memory until a valid successful implementation result. Blocked or rejected work is discarded before that point. Git failures can leave local files for inspection. A later T3 delivery failure does not undo a commit. Inspect the task branch before retrying. The dispatcher rejects link traversal, protected names such as `.env` and `.git`, and protected paths in the committed diff. A name filter cannot identify secrets in arbitrary source files.
- Models receive only the task context and requested operation results. The transport ignores T3-provided MCP servers and instructions. Only Orchestra handles file operations and fixed Git commands. Each stage assumes a trusted local T3 installation, CLI, Orchestra host and repository configuration. The guarantee covers the calls Orchestra can launch and verify. It cannot attest to the provider's internal processing or billing, manual T3 activity, unrelated tasks or stages with the shield off.
- PR publishing, rebases and option-generation turns requiring external tools are unavailable through Strict. Planner and other board utilities retain their normal paths. The review score and board approval rules stay unchanged. Keep automatic approval off when required checks need external tools.

## Verify and troubleshoot

Run `pnpm test` for scripted success and failure cases. On Windows, `pnpm test:strict:t3` builds the ACP entry and uses the installed T3 CLI with a temporary home, database and Git repository. It checks execution, review, correction and re-review with scripted model replies. It leaves the running desktop profile alone and submits no model prompts.

If the ACP provider is missing, check the exact Node and argument paths, rebuild after moving the checkout and refresh after T3 finishes discovery. For an account error, compare the T3 instance ID, login directory and workspace, then sign in with the provider's own CLI. For a disconnected turn, check **Activity**, the T3 thread and the worktree. Single-use references expire and cannot be replayed after a restart.

To disconnect, finish active runs and turn off both shields on affected cards and boards. Choose an ordinary executor when continuing a linked thread. Remove the local provider through T3's settings once the affected threads no longer need it.
