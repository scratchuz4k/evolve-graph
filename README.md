# git-graph

Local, GitKraken-style commit graph viewer with the basic git actions: stage, commit, fetch,
pull, push.

- **Desktop app (Electron, Windows):** tabs, one repository per tab, mixing WSL and Windows
  repos. Each tab starts its own server next to the repo's files (in WSL, or on Windows), so
  git always runs at native speed and reports status correctly.
- **Server + browser:** a small Python server runs plain `git` commands and serves the web UI
  on `127.0.0.1`. No dependencies beyond Python 3.8+ and git.

## Git actions

- **Header:** Fetch (all remotes, prune), Pull, Push. Badges show how far the current branch is
  behind (↓) or ahead (↑) of its upstream.
- **Auto-fetch** (▾ next to Fetch): off / every 1, 5 (default), 15 or 30 minutes. It runs when
  the last fetch (FETCH_HEAD's time) is older than that, only while the window is visible, and
  pauses after an error until a manual Fetch works. Keeps ↓ badges and the merge check current.
- **Stash:** in the `// WIP` panel, **Stash** saves all changes (untracked files too) with an
  optional message. Stashes are listed in the sidebar: click to see the changes, double-click to
  apply, right-click for Apply / Pop / Drop. A stash that applies with conflicts uses the same
  conflict tools and is kept until you drop it.
- **New branch:** header branch menu → **New branch…**, right-click a branch → **New branch from
  X…**, or right-click a commit in the graph → **Create branch here…**. Optionally checks it out.
- **Discard:** `↺` on a file in the `// WIP` panel, or **Discard all…**: back to the last commit,
  staged and unstaged; new untracked files are deleted. Asks first (and suggests Stash). Not
  available for conflicted files or during a merge (use the conflict tools / Abort).
- **Right-click a commit** in the graph: Create branch here, Copy hash, Copy message.
- **Pull mode** (▾ next to Pull): fast-forward only (default), merge, or rebase. Remembered.
- **Push** on a branch without an upstream asks first, then pushes with `-u` to the branch's
  push remote, `remote.pushDefault`, or `origin`.
- **Switch branch:** click the branch name next to the repo name for a list of local branches,
  or double-click a branch in the sidebar. Double-clicking a **remote** branch (e.g.
  `origin/feature`) checks it out as a local branch that tracks it (`git switch -c feature
  --track origin/feature`), or switches to that local branch if it already exists. Uncommitted
  changes come along when they don't conflict; otherwise git refuses and nothing changes.
- **Right-click a branch** in the sidebar: Check out, Pull (current branch) or **Fast-forward
  from origin/…** (any other local branch, updated without switching to it), Merge, Copy name.
- **Merge:** right-click a local or remote branch → **Merge X into <current>** (plain
  `git merge`: fast-forwards when possible, otherwise a merge commit). Follows Skip hooks.
- **Drag and drop:** drag a branch (local or remote) from the sidebar onto a local branch, or
  onto the branch name in the header. Dropping on the current branch offers **Merge X into it**;
  dropping on another branch offers **Check out Y and merge X into it**. Same failsafes and
  confirmation as Merge.
- **Delete a local branch:** right-click → **Delete X…** (not the checked-out branch). Asks
  first; the remote copy is never touched. If git says the branch has unmerged work it asks
  again, saying how many commits exist only on that branch and how to restore it
  (`git branch X <sha>`), before deleting with `-D`.
- **Merge failsafes** (checked in the UI and enforced again by the server):
  - no uncommitted changes to tracked files (untracked files are fine): commit or stash first;
  - the current branch is not behind its upstream: Pull first (merging that upstream itself is
    allowed, it's how you catch up). "Behind" is as of the last Fetch;
  - on a branch, and no merge/rebase already in progress.
  Then a confirmation lists the incoming commits and says whether it's a fast-forward or
  creates a merge commit. Nothing to merge → a toast, no dialog.
- **Conflicts** (from Merge, or Pull with merge/rebase) don't fail the action: it stops, the
  `// WIP` row is selected and shows a yellow banner with the conflicted files. Then
  **Commit merge** (message prefilled with git's "Merge branch …") or **Continue rebase**;
  **Abort** returns to how things were before. The header pill shows `· merging` meanwhile.
- **Resolving conflicts**, per file (marked **U**):
  - **Keep one side:** the `yours` / `incoming` buttons on the file (`upstream` / `yours` during
    a rebase, where git's sides are swapped) take that side's whole file and stage it. If that
    side deleted the file, it's removed.
  - **Conflict editor:** click the file. Each conflict block shows both sides next to each other
    with **Take yours / Take incoming / Take both**; the chosen result appears below and can be
    edited. Unchanged parts are folded. **Save & mark resolved** is enabled once every block is
    decided; it writes the file (keeping its line endings) and stages it. Files whose markers
    can't be parsed open as a plain text editor; binary / huge / deleted files offer only the
    keep-one-side buttons. The server refuses to save text that still has conflict markers.
  - Or resolve in your own editor and press `+` to mark it resolved.
- **Commit:** select the `// WIP` row. Files are split into Unstaged and Staged; hover a file for
  `+` / `−`, or use Stage all / Unstage all. Click a file for its diff (staged or working tree).
  Write a summary (and optional description), tick **Amend** to rewrite the last commit, then
  **Commit** or Ctrl+Enter. The message survives refreshes.
- git never prompts: `GIT_TERMINAL_PROMPT=0`, SSH in batch mode. Failures show git's own output.
- **Credentials:** for a WSL repo with no `credential.helper`, fetch/pull/push pass
  `-c credential.helper=<Windows Git Credential Manager>` so they reuse your Windows GitHub
  login. Nothing is written to your git config.
- **Hooks run** as usual. A hook that needs tools you don't have in WSL makes the commit fail
  and the dialog shows its output. Tick **Skip hooks** in the commit box to commit with
  `--no-verify`; the button then says "· no hooks". The choice is remembered per repository.
- Start the server with `--read-only` to hide and disable all of this.

## Desktop app

Needs Node.js on Windows, plus:
- for repos in WSL: WSL with `python3` and `git` (the tab's server runs there);
- for repos on a Windows drive: Python 3 for Windows and Git for Windows (the server runs on
  Windows). Set `GG_PYTHON` to `python.exe`'s full path if `python` isn't on PATH.

```powershell
cd D:\projetos\git-graph\desktop
npm install          # downloads Electron
npm start            # or: npm run dev
npm run shortcut     # adds "git-graph" to the Start menu (remove: scripts\install-shortcut.ps1 -Uninstall)
```

**Tabs**
- Each tab is one repository with its own server, started next to the files:
  `\\wsl.localhost\<distro>\…` → `wsl.exe -d <distro> -- python3 server.py`, a drive path like
  `D:\…` → `python server.py` with Git for Windows. The tab shows `WSL` or `WIN`.
- **Ctrl+T** / **+** new tab (welcome screen with Open and the recent list), **Ctrl+O** open a
  repository (in a new tab, or in the current one if it's empty; switches to it if it's
  already open), **Ctrl+W** or middle-click close (the last tab closes the window),
  **Ctrl+Tab** / **Ctrl+Shift+Tab** (or Ctrl+PgDn / PgUp) cycle, **Ctrl+1…9** jump. Drag tabs to
  reorder. A dot on the tab: spinner = starting, yellow = merge/rebase in progress, red = failed.
- Each tab keeps its own page: switching is instant and keeps scroll, selection, the commit
  message and an open conflict editor.
- Open tabs come back on the next start; only the active one starts its server right away, the
  others when you first click them.
- Closing a tab closes its server's stdin and the server exits (WSL or Windows): nothing keeps
  running. **New Window** (Ctrl+Shift+N) for side by side.
- `npm run dev` passes `--dev` to the servers: they restart on `.py` changes and pages reload on
  `web/` changes. Changes to `desktop/*.js` need **View → Restart App** (Ctrl+Alt+R).
- State (recent repos, open tabs, window size) is in `%APPDATA%\git-graph\state.json`.
- Smoke test: `$env:GG_SMOKE='\\wsl.localhost\Ubuntu\home\you\repo;D:\some\repo'; npx electron .`
  opens each repo in a tab, lets the pages load, prints one `SMOKE OK … side=wsl|windows rows=…`
  line per tab (or `SMOKE FAIL` plus every console error) and the tab bar, then quits with exit
  code 0 / 1. It doesn't touch your saved tabs or recent list.

If `node_modules\electron\dist\electron.exe` is missing after `npm install`, run
`node node_modules/electron/install.js` (the postinstall script does this).

## Server + browser (no Electron)

From WSL:

```bash
python3 /mnt/d/projetos/git-graph/git-graph ~/cpq2            # opens http://localhost:7777
python3 /mnt/d/projetos/git-graph/git-graph ~/cpq2 --no-open  # just serve
python3 /mnt/d/projetos/git-graph/git-graph ~/cpq2 --dev      # auto restart / reload
```

Optional, to get `git graph` anywhere in WSL:

```bash
mkdir -p ~/.local/bin && ln -s /mnt/d/projetos/git-graph/git-graph ~/.local/bin/git-graph
```

The page can also be installed from Chrome or Edge (**Install app** in the header). That
installed window still needs the server running; the Electron app doesn't.

## Test

```powershell
npm test             # both suites
npm run test:py      # API tests against throwaway repos, in WSL
npm run test:py:win  # the same tests with Windows Python + Git for Windows
npm run test:js      # graph layout + conflict parser tests (node:test)
```

## Layout

```
git-graph          CLI launcher (works through a symlink)
server.py          HTTP server + JSON API (all git calls live here)
web/index.html     page shell
web/style.css      styles, dark default + light via prefers-color-scheme
web/app.js         UI: virtualized commit list, sidebar, detail panel, diff view, search
web/layout.js      lane algorithm (pure function, unit tested)
web/conflict.js    conflict-marker parser for the conflict editor (unit tested)
web/sw.js          service worker for the browser install (not used in Electron)
web/manifest.webmanifest, web/icon*.{svg,png}
desktop/main.js    Electron main: windows, tabs (one view + one server per tab), menu
desktop/preload.js window.gitGraph API for pages (open repo, recent list, report to tab bar)
desktop/tabs.*     tab bar page + its preload (tabs-preload.js)
desktop/start.*    welcome / loading / error screen
desktop/build/icon.ico
desktop/scripts/install-shortcut.ps1
scripts/make_icons.py   renders PNG + ICO icons (npm run icons)
tests/             test_server.py (unittest), layout.test.js (node:test)
```

## API

| Endpoint | Returns |
|---|---|
| `GET /api/state` | repo name, HEAD, branch, dirty file count, change fingerprint (UI polls this) |
| `GET /api/log?limit=&skip=` | commits in `--date-order` across all refs: hash, parents, author, time, refs, subject |
| `GET /api/refs` | branches, remote branches, tags with target commit and ahead/behind |
| `GET /api/commit?h=<hash\|WIP>` | full message, author/committer, parents, changed files with +/- counts |
| `GET /api/commit?h=WIP` | `staged` and `unstaged` file lists, `lastMessage` (for amend), `op` / `opTitle` / `opMessage` / `conflicts` while a merge or rebase is in progress |
| `GET /api/diff?h=<hash\|WIP>&path=&old=&area=` | unified diff of one file (merges: against first parent; WIP `area`: `staged` / `unstaged`) |
| `POST /api/stage` | `{paths}` or `{all: true}` → `git add -A` |
| `POST /api/unstage` | `{paths}` or `{all: true}` → `git reset` (index only) |
| `POST /api/commit` | `{message, amend?, noVerify?}` → `git commit -F - [--amend] [--no-verify]` |
| `POST /api/fetch` | `git fetch --all --prune` |
| `POST /api/pull` | `{mode: ff\|merge\|rebase}` |
| `POST /api/push` | `{setUpstream?}`; without an upstream returns `{needsUpstream, remote, branch}` first |
| `POST /api/checkout` | `{branch}` → `git switch`; `{remote: "origin/x"}` → `git switch -c x --track origin/x` (or switch to an existing local `x` tracking it) |
| `GET /api/merge-check?kind=&name=` | merge preview: `incoming` count, `subjects`, `fastForward`, `upToDate`, `behind`, `blockers` (reasons it can't run) |
| `POST /api/merge` | `{kind: branch\|remote, name, mode?: default\|no-ff\|ff-only, noVerify?}`; on conflicts returns `{conflicts: [...], output}` and the merge stays in progress |
| `POST /api/delete-branch` | `{branch, force?}` → `git branch -d` (or `-D` with force); unmerged → `{needsForce, unique, tip}` |
| `GET /api/conflict?path=` | conflicted file for the editor: `text` (with markers), `stages`, `sides` names, `binary` / `tooBig` / `missing` |
| `POST /api/resolve` | `{path, side: ours\|theirs}` → `git checkout --ours/--theirs` + `git add` (or `git rm` if that side deleted it) |
| `POST /api/resolve-content` | `{path, content}` → writes the merged text and stages it (refused if markers remain) |
| `GET /api/stashes` | `[{ref, index, h, t, msg}]` |
| `POST /api/stash` | `{message?}` → `git stash push --include-untracked` |
| `POST /api/stash-apply` | `{index, h, pop?}` (h must still match `stash@{index}`); conflicts → `{conflicts}` |
| `POST /api/stash-drop` | `{index, h}` |
| `POST /api/branch` | `{name, from?: hash, checkout?}` |
| `POST /api/discard` | `{paths}` or `{all}`: restore to HEAD, delete untracked / newly added |
| `POST /api/abort` | aborts the merge / rebase / cherry-pick in progress |
| `POST /api/continue` | `git rebase --continue` (returns `{conflicts}` if the next commit conflicts too) |
| `POST /api/ff` | `{branch}` → `git fetch <remote> <merge>:refs/heads/<branch>` (fast-forward only, not the checked-out branch) |

POSTs need the header `X-Git-Graph: 1`, return `{ok, output}`, or `{error}` with status 400
(bad input), 409 (git failed / another action running) or 403.

## Safety

- GET endpoints only read. POST endpoints change the repo: one at a time, never prompting,
  never forcing (no force push, no reset of the working tree, no discard). `--read-only`
  turns them off.
- POSTs require the `X-Git-Graph` header (other websites can't send it without a CORS
  preflight, which the server never approves) and a localhost `Origin` when one is sent.
- Stage only accepts paths that `git status` reports; pathspecs are literal
  (`GIT_LITERAL_PATHSPECS=1`), so `*.txt` means a file called `*.txt`.
- Binds to `127.0.0.1`. Requests whose `Host` is not localhost get 403 (blocks DNS rebinding).
- Commit hashes are validated, paths are passed after `--`, untracked-file diffs only for
  paths `git status` reported, static files only from `web/` with a strict name pattern.
- Electron: context isolation + sandbox, no Node in pages, navigation locked to the window's
  own server, external links open in the default browser, only clipboard permission granted.

## Ideas

- Packaged installer (electron-builder) so it doesn't need `npm install`
- Drag a tab out into its own window
- Avatars (Gravatar or GitHub)
- Stash entries in the graph
- File tree view in the detail panel
- Side-by-side diff
- Compare two commits
- More actions: delete remote branch, checkout / cherry-pick / revert a commit, stage hunks
- Open a file or the repo in VS Code / a terminal; file history and blame
