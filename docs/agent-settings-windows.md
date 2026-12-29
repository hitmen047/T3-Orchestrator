# Agent settings on Windows

For enforced subagent choices, see [Strict mode setup and verification](strict-mode.md).
The local ACP command ships with the Orchestra server build. No T3 Code rebuild is required.

These PowerShell examples assume the local branch `feature/advanced-agent-settings`. Its base in this checkout is `main` at `3c1650e`. The direct clone has one remote, `origin`, pointing to `https://github.com/nishantsingh02/T3-Orchestrator.git`. No update step requires a push, a change of remote or a change to the T3 installation.

## Pick the right worktree

Run `git worktree list` in the clone. Open PowerShell in the directory marked `[feature/advanced-agent-settings]`. Another worktree may have `main` checked out with its own changes. Keep those files separate. Use the same PowerShell window for the examples so the backup variables remain available.

```powershell
git worktree list
git status --short --branch
git remote -v
git rev-parse HEAD
if ((git branch --show-current) -ne 'feature/advanced-agent-settings') { throw 'Wrong worktree' }
node --version
pnpm --version
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Dependency install failed' }
```

Use Node 22+ and the pnpm version in `package.json`. If a native SQLite dependency needs a local build, use a compatible Python and Visual Studio C++ toolchain. If npm is installed with Node and `node-gyp` is missing from PATH, prepend `"$(Split-Path (Get-Command npm).Source)\node_modules\npm\bin\node-gyp-bin;"` to `$env:Path` **in this window only** and repeat the frozen install.

## Find and back up the data before the first launch and every update

Check the running **Orchestra** server's **Settings** page. Use its actual port in the following read-only request. Do not start a new version to discover an existing database. Startup applies migrations automatically.

```powershell
$port = 4417
$info = Invoke-RestMethod "http://127.0.0.1:$port/api/settings/info"
$info | Select-Object dataDir, promptsDir, port, fake
if ($info.fake) { throw 'This is the test instance' }
$dataDir = $info.dataDir
```

If Orchestra is already stopped, check the environment of its usual launcher. Set `$dataDir` to that absolute directory. A process can have different variables from your current shell.

```powershell
$dataDir = @($env:T3ORCHESTRA_HOME, $env:YARDMASTER_HOME, $env:T3BOARD_HOME) |
    Where-Object { $_ } | Select-Object -First 1
if (-not $dataDir) {
    $dataDir = @('t3orchestra', 'yardmaster', 't3-board') |
        ForEach-Object { Join-Path $env:APPDATA $_ } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Select-Object -First 1
}
if ($dataDir) { Get-ChildItem -LiteralPath $dataDir -Force }
```

The usual path is `%APPDATA%\t3orchestra`. Older names can be adopted at startup. Confirm the folder and database, including any `-wal` file. Resolve any relative override from the original process's working directory. An empty or missing directory is expected only for a first-ever installation. Skip the data copy only when you have verified there is no previous data. Fake mode normally uses a `-fake` suffix, **unless a home override is present**.

Choose **Pause all**, let active work and outstanding reviews finish, then stop the writing Orchestra process with Ctrl+C in its own terminal. Stop any other writers to the same directory. Closing a browser tab leaves the server running. Check the listener with `Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue`. Do not copy a live SQLite file. For a service that cannot stop, arrange downtime or use SQLite's online backup API and coordinate a consistent copy of the other files.

Copy the entire offline directory, including SQLite sidecars, the settings table and any `prompts` overrides. Keep backups private. The example writes a new sibling directory and compares hashes before opening only the copy in read-only mode. Check the record counts against the boards you expect. Save the verified directory name and the exact revision of the code that **wrote** those data in your backup notes, outside Git.

```powershell
# Run in the feature worktree, with all writers stopped.
$ErrorActionPreference = 'Stop'
$source = (Get-Item -LiteralPath $dataDir).FullName
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path (Split-Path -Parent $source) "orchestra-backup-$stamp"
if (Test-Path -LiteralPath $backupDir) { throw 'Choose a new backup name' }
Copy-Item -LiteralPath $source -Destination $backupDir -Force -Recurse

function Test-OrchestraDataCopy([string]$original, [string]$copy) {
    foreach ($file in Get-ChildItem -LiteralPath $original -Force -File -Recurse) {
        $relative = $file.FullName.Substring($original.Length).TrimStart('\')
        $copied = Join-Path $copy $relative
        if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $copied).Hash) {
            throw "Backup mismatch in $relative"
        }
    }
    $db = @('t3orchestra.sqlite', 'yardmaster.sqlite', 't3board.sqlite') |
        ForEach-Object { Join-Path $copy $_ } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $db) { throw 'No Orchestra database in the copy' }
    Push-Location apps\server
    try {
        @'
const Database = require('better-sqlite3')
const db = new Database(process.argv[2], { readonly: true, fileMustExist: true })
try {
  if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw Error('SQLite integrity check failed')
  if (db.pragma('foreign_key_check').length) throw Error('Check foreign key violations before proceeding')
  for (const table of ['boards', 'tasks', 'runs', 'settings']) {
    console.log(table, db.prepare('select count(*) from ' + table).pluck().get())
  }
} finally {
  db.close()
}
'@ | node - $db
        if ($LASTEXITCODE -ne 0) { throw 'Backup verification failed' }
    } finally {
        Pop-Location
    }
}
Test-OrchestraDataCopy $source $backupDir
Write-Output "Verified backup $backupDir"
```

Before first use, record the revision of the previous installation separately, for example `git rev-parse main` if that checkout ran it. For later updates, the local backup branch below identifies the running feature revision. Keep any uncommitted edits outside this procedure. A Git branch contains committed files only.

## Test and run

Run checks from the feature worktree. No lint script is defined. Tests use temporary repositories and SQLite databases. For interactive fake runs use a disposable Git repository, a **new empty home**, and free ports. A fake agent can still create real worktrees and commits. Never point a fake server at a production backup.

```powershell
pnpm typecheck
if ($LASTEXITCODE -ne 0) { throw 'Typecheck failed' }
pnpm test
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
```

For normal use, keep the verified original data directory and the same settings as the previous launcher. In a clean shell, `T3ORCHESTRA_FAKE_T3` and its old aliases must be unset or disabled. Start T3 Code normally. Check that no other Orchestra instance is writing to the directory. The production server serves the built UI at `http://127.0.0.1:4417` by default.

```powershell
if ((git branch --show-current) -ne 'feature/advanced-agent-settings') { throw 'Wrong worktree' }
# If a custom home was in use, set it to the verified original path in this process.
# $env:T3ORCHESTRA_HOME = $dataDir
pnpm start
```

For development use `pnpm dev` in the same worktree, with the default API port 4417 and Vite port 5173 free. Run one server at a time. Check **Settings**, boards, task history and **Refresh T3 models** before resuming Auto-run.

## Update T3 Code independently

Use T3 Code's normal updater. Leave its CLI launcher, provider credentials and data in place. Restart T3 Code, then use **Settings → Test connection** in Orchestra to discard cached launcher information. **Refresh T3 models** rechecks the catalog and command flags. To diagnose a different installation, use the configured CLI path in `/api/settings/info` instead of a different `t3` on PATH.

```powershell
t3 --version
t3 thread start --help
t3 thread send --help
t3 thread configure --help
t3 auth session issue --help
```

A missing command or flag disables that capability. Advanced selection also needs the public T3 MCP capability catalog on the local server. The adapter uses the CLI's existing authorization to request a short-lived read-only session. Do not issue or paste a token manually. With a partial model list, try the model ID in the search box. If the catalog is unavailable, reconnect T3 and use **Refresh T3 models** before editing advanced options.

A missing account or level remains saved. Reconnect it or choose a compatible setting before retrying. Existing runs keep their recorded settings. Earlier boards can still start and send without reasoning flags or thread configuration. See [agent settings](agent-settings.md) for the limits of the checks. A real task can consume provider quota even when used as a connectivity test.

## Update Orchestra in the local branch

Back up and stop the writers first. Check the branch, local modifications and remotes again. Save the current committed revision under a new local name.

```powershell
if ((git branch --show-current) -ne 'feature/advanced-agent-settings') { throw 'Wrong worktree' }
$pending = git status --porcelain=v1 --untracked-files=all
if ($LASTEXITCODE -ne 0 -or $pending) { throw 'Preserve your changes before merging' }
git remote -v
$backupRef = 'backup/agent-settings-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
git branch $backupRef HEAD
if ($LASTEXITCODE -ne 0) { throw 'Could not save the current revision' }
git rev-parse $backupRef
```

Select **one** source. With this direct clone keep `origin`. In a fork with your own `origin`, set `$remote = 'upstream'` only if that remote already points to the original repository. Stop if its identity cannot be verified. Review URLs locally and avoid publishing them if they contain credentials.

```powershell
$remote = 'origin'  # Direct clone. For a fork use 'upstream' here.
$url = git remote get-url $remote
if ($LASTEXITCODE -ne 0 -or $url -notin @(
    'https://github.com/nishantsingh02/T3-Orchestrator.git',
    'https://github.com/nishantsingh02/T3-Orchestrator',
    'git@github.com:nishantsingh02/T3-Orchestrator.git'
)) { throw 'Verify the upstream remote' }
git fetch $remote main
if ($LASTEXITCODE -ne 0) { throw 'Fetch failed' }
git log --oneline HEAD..FETCH_HEAD
git diff --stat HEAD...FETCH_HEAD
git merge --no-ff --no-commit FETCH_HEAD
git status
```

Inspect the changes, especially the adapter, settings and migration history. Conflicts are possible. Drizzle uses the journal timestamps to determine which migrations to run. If upstream adds a migration with the same index or an earlier timestamp, reconcile the histories and test the combined upgrade on disposable databases from both sides. Preserve published migrations and arrange a new forward migration if needed. Never test a disputed migration on the working database.

To cancel an unfinished merge, run `git merge --abort` while `MERGE_HEAD` exists. If already up to date there is no merge to finish. To finish an actual merge, resolve conflicts, stage only resolved files by name, inspect `git diff --cached`, run `git diff --cached --check`, repeat the frozen install and all three checks above. Only after successful checks run `git commit` for the merge. Then start from this feature worktree. No change to local `main` is needed.

## Roll back in separate directories

A code checkout does not undo SQLite migrations. Restoring an earlier database omits all later updates, and cannot restore Git branches, worktrees, T3 threads or remote actions. Stop writers and make another verified backup of the latest data first. Record both paths. Select the matching old pair in `$backupRef` and `$backupDir`. For the first upgrade, use the actual older revision instead of the feature backup branch if the data came from `main`.

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$oldCode = Join-Path (Split-Path -Parent (Get-Location).Path) "orchestra-code-$stamp"
$oldData = Join-Path (Split-Path -Parent $backupDir) "orchestra-restore-$stamp"
if ((Test-Path -LiteralPath $oldCode) -or (Test-Path -LiteralPath $oldData)) { throw 'Choose new paths' }
git worktree add --detach $oldCode $backupRef
if ($LASTEXITCODE -ne 0) { throw 'Could not check out the saved revision' }
Copy-Item -LiteralPath $backupDir -Destination $oldData -Force -Recurse
Test-OrchestraDataCopy $backupDir $oldData
Set-Location -LiteralPath $oldCode
$env:T3ORCHESTRA_HOME = $oldData
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Install failed' }
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
```

Review the saved automation state and external work before deliberately running `pnpm start` in this shell. A restored board may still refer to live projects. Do not overwrite the newer data, open the sole backup in Orchestra, run two writers, or automatically resume a restored queue. The home override is local to this PowerShell session.
