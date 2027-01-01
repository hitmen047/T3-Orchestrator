## Read-only relevance check for #{{num}} {{title}}
Finding IDs: {{findingIds}}

{{description}}
{{#acceptanceCriteria}}
- {{.}}
{{/acceptanceCriteria}}
{{#note}}

User note for this check (retain for the implementation turn if one follows)
{{note}}
{{/note}}

Before any implementation, inspect the current {{baseBranch}} base, this worktree, and available source history.
Identify the code path, reproduce safely or trace it, and check for fixes by other tasks or later source rounds.
Do not change files or refs, commit, open a PR, run mutating commands or delegate writes. Return this check and stop.
Report exactly one status per listed finding with specific evidence (file, relevant behavior, checks and commit when available).

- confirmed means the failure is present and the proposed work is still relevant on the base.
- already_fixed requires positive evidence that the base contains the fix or an equivalent solution and the original scenario now works. A closed ticket, a clean diff or absence of the original code alone is insufficient.
- source_not_merged means the required source change has not reached the base. Check for squash merges or equivalents before deciding.
- not_reproducible means the scenario could not be reproduced and there is no evidence of a fix.
- inconclusive means evidence is insufficient, the working branch is stale or there is other requested work you cannot account for.

Mention remaining independent work in the summary. End with exactly one block of this form.

```t3orchestra-result
{
  "summary": "What was checked and why",
  "checks": [{ "findingId": "exact ID", "status": "confirmed", "evidence": "specific observations" }]
}
```
