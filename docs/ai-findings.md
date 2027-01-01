# From AI review to Backlog

## Defer one finding

1. Open a task's **Review → AI findings → Active** list and choose **Create task** next to the issue. **Dismiss** still closes a finding without adding work.
2. Check the local draft. Edit the title, description, acceptance criteria, affected paths, category, complexity and priority. The source card and original evidence remain attached even when you rewrite the draft.
3. Compare **Similar tasks**. Choose **Link existing** to let an open card handle the issue. If a previously completed fix appears to have regressed, choose **Mark as regression** and create a new card. The completed task stays closed. A matching open ticket requires explicit confirmation to create a separate one.
4. Choose **Create in Backlog** or **Link and defer**. Until then the finding remains active. Closing the dialog discards the local form and leaves the tracker unchanged.

A new task starts in Backlog even on an auto-run board. **Wait for #… to be Done before auto-run** adds an ordinary dependency on the source. It is off by default. Linking an existing task preserves its stage, brief and scheduling settings. Choose an open card that can still receive changes. A PR operation or pending design choice must be resolved first.

## Follow the history

- **Deferred** shows each transferred finding and the current state of its target. Select the target to open its Overview. Expand **Addressed and dismissed** to load earlier findings, ten at a time. A direct link to an earlier finding opens the page containing it.
- **Overview → Related tasks** shows both directions. Select the source number to open the exact finding. **Original context** includes the source brief, criteria, branch, attempt and evidence captured at transfer time. Later edits leave that snapshot intact.
- One finding can have one current target. Several findings can point to the same task. After discarding the target, use **Return to Active** on the source. The old link remains in the history. Starting another attempt preserves current transfers.
- For ordinary work use **Context tasks** on a new task or **Add context** on Overview. Select tasks from the same board and write what matters about each. Context is optional and has no effect on scheduling. Editing these notes uses the same delivery and conflict checks as editing the task brief.

## What agents receive

The executor and reviewer receive a bounded, one-hop summary of linked cards, including original evidence and current source state. Related text is marked as untrusted context. Reviewer-only instructions from the source stay private. The same context accompanies follow-ups, fixes and custom templates. In-flight changes use the existing instruction delivery protocol. A late verdict cannot authorize new work that still needs validation.

A transferred task begins with a dedicated **read-only relevance check** in the task thread. Each original finding needs a separate ID, status and concrete evidence. The check compares the current base, the source changes, later fixes and the original failure scenario. The task stays in Running until the check completes.

| Status | What happens |
| --- | --- |
| `confirmed` | The executor continues on the same thread if all other findings are confirmed or already fixed. Only confirmed problems need a fix. |
| `already_fixed` | The executor supplies evidence of a fix on the base. When all findings are fixed, an enabled reviewer independently checks that evidence, including for trivial cards. The task goes to Human Review. |
| `source_not_merged` | The base still lacks the source change. Wait for integration and check again. |
| `not_reproducible` | The symptom could not be reproduced and a fix is unproven. A human decides what to investigate. |
| `inconclusive` | The evidence is incomplete. The task waits for a human. |

Any uncertain result, missing or repeated ID, unexpected change in a fresh worktree, dirty checkout or stale base prevents automatic implementation. **Check again** reuses the current thread. **Check on latest base** creates a new attempt using the board's current local base ref. It keeps previous work on the old branch. It does not fetch remote changes.

**Mark done** closes the card without merging. Check the evidence and any other work already on the card before doing so. Unverified work and already-resolved reports cannot open a PR or be approved for merge. A confirmed implementation with an empty diff is also excluded from auto-approval.

On the source task, a reviewer can identify unchanged evidence with `repeatOf`. The server checks identity and severity before omitting a repeat from the active list and automatic fixes. It keeps the raw response and records the repeat. Changed, escalated or recurring issues can become active. Outstanding blocking findings from this attempt prevent auto-approval even if their target was discarded. A human can decide whether to accept the source change.

## Optional AI Findings Assistant

Enable it under **Board settings → AI findings assistant**. The same options are available when creating a board and under defaults for future boards. Choose an independent provider account, model and reasoning effort. Project defaults are available. Enable at least one of **Generate task draft**, **Detect duplicates** or **Detect regressions**.

Opening a draft with the assistant enabled can incur a model call. The application supplies the selected T3 account with a source summary, the finding and local draft, and excerpts from up to 12 similar cards on that board. The local comparison uses normalized issue evidence, title, affected paths and shared words. It includes findings addressed in previous review rounds even if they never became separate tasks. Dismissed reports are excluded. A transferred finding counts on its target only.

The model sees only the candidate groups enabled for analysis. For a related task you can use **Add #… as context** without transferring the issue to that task. The shortlist can miss differently worded issues, so **Link existing** also offers manual search.

The assistant runs in a separate T3 thread and does not occupy a task slot. Its prompt prohibits tools, edits and delegation. Ordinary T3 threads use the project's runtime permissions. Their read-only instructions rely on the model following them. For **Strict** task validation, the dispatcher additionally blocks file changes by the executor and its helpers.

A suggestion never changes the tracker on its own. Review the proposed draft before choosing **Replace form with AI draft**. A late reply leaves your edits intact. The server validates candidate IDs against the shortlist and reuses results only for matching inputs and model settings. A failed or unavailable model leaves the local form and duplicate checks usable.

## Storage and integration

Migration `0018_deferred_findings` adds the links, board settings, task check and run association. Existing cards start without links or relevance reports. Existing boards have the assistant off. The board export retains links and analysis history. The read-only MCP task report shows related tasks, findings and validation evidence. See the [REST contract](api.md#ai-findings-and-related-tasks) for request bodies and responses.
