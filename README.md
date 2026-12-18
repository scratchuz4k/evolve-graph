# evolve-graph

Local, GitKraken-style commit graph viewer with the basic git actions: stage, commit, fetch,
pull, push.

- **Desktop app (Electron, Windows):** a Home overview of all your repositories (WSL and Windows
  mixed) and the full git UI for the one you open. Each repository's server runs next to its
  files (in WSL, or on Windows), so git always runs at native speed and reports status correctly.
- **Server + browser:** a small Python server runs plain `git` commands and serves the web UI
  on `127.0.0.1`. No dependencies beyond Python 3.8+ and git.

## Commit drawer

Click a commit (or `// WIP`) and its details slide in from the right over the graph: subject,
refs, message, author (and committer when it differs: e.g. GitHub for PR merges, or a later
rebase/amend), parents with their subjects (for a merge: **into** = first parent, **merged** =
the branch that came in; click to jump), then the changed files.

- **Esc** or `×` closes it (Esc first closes an open diff); **Enter** reopens it. Arrow keys / `j`
  `k` move through commits without opening it.
- **Pin** keeps it docked beside the graph instead of floating over it (opens on start).
- **Folder tree** button: files grouped by folder (single-child chains like `a/b/c` share a
  row; click a folder to fold it). Applies to the working tree lists too. Remembered.
- **Resize:** drag its left edge; double-click the edge to reset. The branch sidebar resizes the
  same way from its right edge. Both widths are remembered.

## Git actions

- **Header:** Fetch (all remotes, prune), Pull, Push, centered. Under each name a status line:
  when the last fetch was, and the upstream Pull / Push use (or "no upstream", "publish
  branch", "upstream deleted"). A blue count shows how many commits there are to pull or push;
  while one runs its arrows move.
- **Auto-fetch** every 5 minutes. It runs when
  the last fetch (FETCH_HEAD's time) is older than that, only while the window is visible, and
  pauses after an error until a manual Fetch works. Keeps ↓ badges and the merge check current.
- **Stash:** in the `// WIP` panel, **Stash** saves all changes (untracked files too) with an
  optional message. Stashes are listed in the sidebar: click to see the changes, double-click to
  apply, right-click for Apply / Pop / Drop. A stash that applies with conflicts uses the same
  conflict tools and is kept until you drop it.
- **New branch:** right-click a branch → **New branch from
  X…**, or right-click a commit in the graph → **Create branch here…**. Optionally checks it out.
- **Discard:** `↺` on a file in the `// WIP` panel, or **Discard all…**: back to the last commit,
  staged and unstaged; new untracked files are deleted. Asks first (and suggests Stash). Not
  available for conflicted files or during a merge (use the conflict tools / Abort).
- **Right-click a commit** in the graph: Create branch here, Copy hash, Copy message.
- **Pull mode** (▾ next to Pull): fast-forward only (default), merge, or rebase. Remembered.
- **Push** on a branch without an upstream asks first, then pushes with `-u` to the branch's
  push remote, `remote.pushDefault`, or `origin`.
- **Sidebar sections:** Local starts open; Remote, Tags and Stashes start folded. Which ones are
  open is remembered.
- **Branch panel:** click a branch in the sidebar (local or remote) to jump to it and open its
  panel beside the sidebar, level with the branch; click it again, press Esc or click elsewhere
  to close (desktop app, with the integrations connected): its
  pull request (number and state in the pill, title, base, requested reviewers, labels;
  **Create pull request…** when it has none open), its CI checks (summary and a bar of passed / running / failing, then every check,
  failing first, with its time and a link to its run; **+N more** past five) and its Jira issue
  (the key opens the ticket, where the status button is **Move to…**).
- **Switch branch:** double-click a branch in the sidebar (or right-click → Check out). Double-clicking a **remote** branch (e.g.
  `origin/feature`) checks it out as a local branch that tracks it (`git switch -c feature
  --track origin/feature`), or switches to that local branch if it already exists. Uncommitted
  changes come along when they don't conflict; otherwise git refuses and nothing changes.
- **Right-click a branch** in the sidebar: Check out, Pull (current branch) or **Fast-forward
  from origin/…** (any other local branch, updated without switching to it), Merge, Copy name.
- **Merge:** right-click a local or remote branch → **Merge X into <current>** (plain
  `git merge`: fast-forwards when possible, otherwise a merge commit). Follows Skip hooks.
- **Drag and drop:** drag a branch (local or remote) from the sidebar onto a local branch
  in the sidebar. Dropping on the current branch offers **Merge X into it**;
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
- **Diff view:** syntax colours (brackets by depth), the changed words of an edited line marked.
  Code size: Ctrl + mouse wheel over the code, Ctrl+= / Ctrl+− / Ctrl+0 while a diff is open, or
  the − 100% + buttons in its bar (remembered).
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

### Install (Windows)

Run `evolve-graph-setup-<version>.exe`. It installs for your user only (no admin), in
`%LOCALAPPDATA%\Programs\evolve-graph`, with Start menu and desktop shortcuts; uninstall from
Settings → Apps. The installer isn't code-signed, so SmartScreen may say "Windows protected your
PC": **More info → Run anyway**.

The app doesn't bundle git or Python. It needs:
- for repos on a Windows drive: [Git for Windows](https://git-scm.com/download/win) (includes Git
  Credential Manager, used by "Use git's GitHub login") and [Python 3](https://www.python.org/downloads/)
  (tick "Add python.exe to PATH"). Set `GG_PYTHON` to `python.exe`'s full path if `python`
  isn't on PATH;
- for repos in WSL: WSL with `python3` and `git` (the tab's server runs there).

Settings, Home and integration logins live in `%APPDATA%\evolve-graph`, so they survive
updates and are shared with a run from source. Logins are encrypted for the Windows user who
saved them: copying `state.json` to another PC doesn't carry them over; connect there again.

**Updates:** the installed app looks at this repository's GitHub releases shortly after it starts and
every 4 hours, and downloads a newer version in the background. The bottom bar then offers **Restart to
update to x.y.z**; it never restarts by itself, and if you ignore it the update is installed when you
quit. **Help → Check for Updates…** checks now. Versions before 0.2.0 can't update themselves: install
0.2.0 or later over them once. Updates need the repository to be public; a run from source has none.

**Build the installer:** `cd desktop`, `npm install`, then `npm run dist`: writes
`desktop\dist\evolve-graph-setup-<version>.exe` (`npm run dist:dir` builds just the unpacked app
in `dist\win-unpacked`). `server.py` and `web/` are copied next to the app (in `resources\`).

**On GitHub** (`.github/workflows/build.yml`): every push to `main` and every pull request runs the
tests and builds the installer, kept for 30 days as the run's `evolve-graph-setup` artifact. For a
release, bump `version` in `desktop/package.json` (`npm version <x.y.z> --no-git-tag-version` in
`desktop` updates the lockfile too), commit, then push a tag with the same version:
`git tag v<x.y.z>`, `git push origin v<x.y.z>`. Once the tests pass, the installer is published on
the repository's Releases page, with the `latest.yml` and `.blockmap` files that installed copies
read: publishing a release updates everyone who has the app.

### Run from source

Needs Node.js on Windows, plus the same git / Python as above.

```powershell
cd D:\projetos\evolve-graph\desktop
npm install          # downloads Electron
npm start            # or: npm run dev
npm run shortcut     # adds "evolve-graph" to the Start menu (remove: scripts\install-shortcut.ps1 -Uninstall)
```

**Home**
- Left: the views. **Home** (your repositories and, with Jira connected, My issues), then one per
  integration: **Jira** (a board's sprints and backlog), **GitHub** (your GitHub repositories) and **Sentry** (unresolved errors). The last one shown is remembered; **/** filters
  the view you're on.
- The **Home** view: a compact card per repository: its branch, ↓ behind / ↑ ahead, changed
  files (or clean), stashes, merge/rebase in progress, conflicts, a failed fetch, and how long
  ago the last commit was. Hover a card for its path, last commit and last fetch. Cards needing attention get a yellow (merge, conflicts) or red (can't
  read) border. `WSL` / `WIN` says where git runs for it.
- Click a card to open the repository (middle-click: in a new window). The **⌂** button in the
  repository header or **Ctrl+H** goes back to Home.
- **Add repository…** puts a repo on Home; opening one with Ctrl+O adds it too. **⋯** on a card:
  Open, Open in new window, Open in VS Code, Open in terminal, Show in Explorer, Remove from Home
  (the files stay). Drag cards to reorder; **/** filters by name, path or branch.
- Home refreshes itself when you come back to it and every minute while it's focused (each
  repository also auto-fetches every 5 minutes while open).
- Card status comes from one-shot `server.py --status` runs (one process per WSL distro / one on
  Windows), so Home doesn't keep servers running.

**Setup checks (bottom bar)**
- A bar along the bottom of the window (Home and repositories) says **Setup OK** or how many
  things evolve-graph needs are missing (**2 setup problems**). Click it to show or hide the
  **Setup checks** panel: each tool, its version or what's wrong, and how to fix it (with a
  download link). **↻ Re-check** after installing something; Esc or **×** closes it.
- Checked: Git for Windows; Python 3.8+ on Windows (also catches the Microsoft Store `python`
  shortcut that isn't a real Python; honours `GG_PYTHON`); for each WSL distro holding a repository
  on Home, that the distro exists and has `git` and `python3` 3.8+. Shown but not counted
  (optional): Git Credential Manager, and WSL when no repository is in WSL. Python on Windows
  becomes optional once every repository on Home is in WSL.
- The panel opens by itself when something needed is missing, once per set of problems: after
  you close it, it stays closed until a different problem shows up. While it's open, repository
  views shrink to stay above it.
- Results are cached until the repositories on Home change side (Windows / which WSL distro), or
  for 10 minutes.

**Integrations and Clone**
- **Integrations** (**+** next to "Integrations" in Home's left menu): one tab per integration (green dot = connected).
- **GitHub** tab, three ways to connect:
  - **Sign in with GitHub** (device flow): evolve-graph shows a short code (and copies it), opens
    github.com/login/device, you enter it and authorize. Needs a one-time setup: create an
    OAuth App on GitHub (Settings → Developer settings → OAuth Apps; callback URL
    `http://localhost`, tick **Enable Device Flow**) and paste its **Client ID** (not a secret;
    or set `GG_GITHUB_CLIENT_ID`). If an organization restricts third-party apps, its private
    repos appear once an owner approves the app; creating the app under the organization avoids
    that.
  - **Use git's GitHub login**: asks Git Credential Manager (`git credential fill`, no prompt)
    for the login your pushes already use. Nothing is stored by evolve-graph and no approval or
    setup is needed; Disconnect doesn't log git out.
  - **Advanced: personal access token** (classic with `repo`, or fine-grained with Contents +
    Metadata read).
  Sign-in and token logins are stored encrypted by Windows for your user (Electron
  `safeStorage`, DPAPI) in `state.json`; only the main process uses them; **Disconnect** deletes
  them.
- **Jira** tab (Jira Cloud): site (`acme`, `acme.atlassian.net` or any Jira URL), your Atlassian
  email and an [API token](https://id.atlassian.com/manage-profile/security/api-tokens). It sees
  what you see in Jira; no admin approval. The token is stored encrypted like GitHub's.
  - **Start work: branch names**: template with `{key}` (required), `{Summary}` (summary as
    written), `{summary}` (lowercase), `{type}`, `{project}`; max length (cut at a word, 0 = no
    limit; default 60); the default branch to start from (default `dev`). Live example.
    Default template `{key}-{Summary}` → `CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items`.
    Accents are dropped; spaces and characters git refuses become `-`.
  - **After Push: move the issue** (off by default): a transition or status name (suggestions
    from your issues' statuses), e.g. `Code Review`. After a successful Push of a branch that
    names an issue, that issue is moved with the transition of that name, or else the one leading
    to a status of that name; a toast says what happened (moved, already there, no such
    transition from its status, or Jira's error).
- **My issues** (Home view, under the repositories): open issues assigned to you
  (`assignee = currentUser() AND statusCategory != Done`), grouped In progress / To do, newest
  update first, one line each: type, key, summary with its parent after it, status, priority. Filter box, ↻ reloads (otherwise cached a
  minute). "⑂ cpq2" shows where the issue's branch is checked out. The key opens it in Jira.
- **Jira view**: a project's **Backlog** (picker by project name, shown when there's more than
  one; remembered; first time the project your issues are in). Under the hood a backlog belongs
  to a Jira board; its name only shows when a project has several. Active sprints (open), future sprints (folded; click a header to
  open), then the **Backlog**: dates, goal, a done / in progress bar per sprint, and a table of
  tickets (type, key, summary, status, priority, assignee, branch; click a header to sort).
  **Only my issues** and a filter (key, summary, status, assignee). Kanban boards show just their
  backlog. Jira Software Agile API (`/rest/agile/1.0/board…`), same API token; cached a minute,
  ↻ reloads.
- **Ticket drawer** (click a ticket, here or in My issues): status (click it for **Move to…**,
  the issue's transitions), priority, assignee,
  reporter, type, sprint, parent, labels, components, fix versions, created / updated; the
  description; sub-tasks and linked issues (click one to open it); the latest 10 comments.
  Description and comments are Jira's HTML cut down to plain formatting (no scripts, images,
  styles or attributes; tags that could load anything are renamed before parsing). Pinned at
  the bottom, next to the buttons, the branch panel (Start work):
  - **Repository** dropdown, each with what's checked out there (remembers the last one per Jira
    project).
  - **Branches for KEY**: the repository's branches whose name has the issue key (local and
    remote, newest first, which one is checked out), each with **Check out** (a branch only on
    origin is checked out tracking it). When there are some, they're all the panel shows, plus a
    **+ New branch** button that opens the form below; with none, the form shows directly.
  - **New branch**: name from the template (if it's taken, the next free `…-2` is suggested), and
    **Start from**: any of the repository's branches (suggestions list them all; typing filters).
    A local name like `dev` starts from `origin/dev` when it exists (newest). **Fetch first**
    (remembered) fetches before. The new branch tracks nothing, so the first Push publishes it
    under its own name. Typing the name of a branch that exists checks that one out instead.
  - Uncommitted changes come along when they don't conflict. Then the repository opens. Jira
    itself isn't changed (no transition, no assignment). Runs `server.py --branches REPO` and
    `server.py --start-branch REPO NAME BASE [--fetch]` on the repository's side.
- **In a repository** (with Jira connected), a branch names an issue when its name has the key
  as the branch name template writes it: uppercase, not glued to other letters or digits
  (`feature/CPQ-571-fix-total`, `CPQ-571-Display-…`, `story/CPQ-571`; the first key wins):
  - The checked-out branch's issue: a pill next to the repository name (key + status) and a card
    at the top of the working tree panel (key, status, summary, assignee, type, ↗ opens it in
    Jira). Click the key, the summary or the pill for the **full ticket** in the drawer: the same
    ticket as Home's ticket drawer, drawn by the same code (`web/ticket.js`), without Start work;
    ↻ reloads; linked issues, sub-tasks and the parent open there too).
  - **Move to…**: click the status (card or ticket) for the issue's transitions now
    (`Transition → Status`); picking one applies it and refreshes the card, the branch panel and Home.
  - **Branch panel** (click a local branch in the sidebar): its issue key (opens the ticket,
    with **Move to…**), status and a link to Jira. One JQL search (`key in (…)`) for all the branches,
    cached a minute (re-asked when the branches change, and every 1½ minutes while the window is
    shown). Keys Jira doesn't know or you can't see show nothing.
  - **Commit summary**: on such a branch an empty summary starts as `CPQ-571: ` (cursor after
    it). Only once per branch: what you type, or deleting it, is kept. The prefix alone doesn't
    count as a message (Commit stays disabled; Amend still starts from the last message).
- **Sentry** tab (sentry.io, or a self-hosted Sentry's address): a personal token (Settings →
  Account → API → Personal Tokens) with `org:read`, `project:read`, `event:read` and
  `event:write` (resolve / ignore). Stored encrypted like the others. With several organizations,
  pick one. **Projects and their repositories**: each Sentry project points to the Home
  repository its code is in, and several can point to the same one (a Laravel backend and its
  frontend). **Auto** (default) picks the repository named like the project (folder or remote
  name), else the one whose name starts the project's (`cpq-api`, `cpq-web` → `cpq`); or
  choose one, or **None**. sentry.io's regions (us / de) are followed; the token only goes to
  `*.sentry.io` or the address you entered.
- **Sentry view**: the organization's unresolved issues (most recently seen first, up to 100),
  grouped by project, with a project picker and filter: level, type and message, culprit,
  New / Regressed / Escalating / Unhandled, last and first seen, events in the last 24 hours
  (bars), events and users. Click one for the **issue drawer**: Resolve, Resolve in next release,
  Ignore (or Reopen), the latest event's stack trace (newest frame first; your app's frames with
  their code and the line that failed; runs of library frames folded), chained exceptions,
  request, breadcrumbs and tags. A frame whose file is in the project's repository opens there in
  your editor (Laravel's paths like `/app/Http/…`, full server paths with leading folders
  dropped, and bundler paths like `webpack:///./resources/js/app.js` or `app:///…`; frontend
  frames point to source files only when sourcemaps are uploaded to Sentry). Lists and issues
  are cached a minute (↻ reloads).
- **In a repository** (with Sentry connected and projects pointing to it): a pill in the header
  with the number of unresolved issues of all its projects (checked at most once a minute, and
  every two minutes while shown). Click it for the list in the drawer (one list per project when
  there are several), then an issue: the same drawer as Home's, with frames opening from this
  repository.
- **GitHub view**: your GitHub repositories, split into **On Home** (matched by the origin URL of
  your Home repositories: **Open**) and **Not cloned** (**Clone…** opens Clone with it picked).
  Above them **My pull requests** (open, yours) and **Review requested** (open, waiting for
  your review), from GitHub's search; click one to open it on GitHub. Search box filters all
  three, ↻ reloads.

**Pull requests** (repository view, with GitHub connected)
- Remote branches (`origin/x`) on GitHub show their pull request in the sidebar: a pill with the
  number, green = open, grey = draft, purple = merged, red = closed. Hover for the title and base;
  click to open it in the default browser. A local branch shows its upstream's pull request in
  its panel (click the branch): the pill with number and state, and the title. The open one wins over older merged/closed ones; a
  merged or closed one shows only while the branch is still at that pull request's last commit
  (so a long-lived `dev` that moved on isn't marked merged).
- Pull requests are listed once per GitHub remote (every open one plus the 100 most recently
  updated), plus a fork's parent repository, where its pull requests usually go. Cached about
  a minute; asked again when the branches change, after Push and after Create.
- **Create pull request…**: offered after a Push (for a branch with no open pull request; not
  for main/master/dev/develop/trunk), and from right-click on a branch that has an upstream (or
  a remote branch) and no open pull request. Opens in the drawer (pin, resize, Esc like a
  commit) with the base repository (a fork's
  parent first), base branch (the one used last time for that repository, else its default
  branch), title, description (Write / Preview of the Markdown, Ctrl+Shift+P switches) and
  **Create as a draft**; Ctrl+Enter creates. When the branch
  name carries a Jira issue key (as Start work names branches) and Jira is connected, the title
  is `KEY: summary` and the description links the issue; without Jira the title is `KEY: words
  of the branch name`. The description then gets the repository's **pull request template**
  (pull_request_template.md in .github/, the root or docs/, or a PULL_REQUEST_TEMPLATE/ folder;
  from the base repository's default branch, as GitHub does); with several, a picker switches
  them (asking first when the text was edited). Below the form: the **commits** and **changed
  files** the pull request would hold (GitHub's compare of base...branch, again when the base
  changes or with ↻), a warning when there is nothing to merge; click a file for its diff,
  a commit to find it in the graph. GitHub's own refusals ("A pull request
  already exists…", "No commits between…") are shown as they are.
- Right-click a branch with a pull request → **Open pull request #N**.
- The main process makes the GitHub calls; repository pages only get the results. The
  repository's remotes are read with `server.py --remotes REPO` on its side.
- **Clone…** (Home view): pick from your GitHub repositories (search, private/fork/archived
  tags, most recently pushed first) or paste any URL (https, ssh, `git@host:path`, or a local
  path). Choose the folder name and the folder to clone into (starts at the last one used),
  watch git's progress, and the repo lands on Home (and opens, unless you untick that).
- The clone runs with the git on that folder's side (WSL folder → WSL git, Windows folder →
  Git for Windows) via `server.py --clone URL DEST`. For `https://github.com/` URLs the token is
  passed on the process's stdin and given to git as an HTTP header through `GIT_CONFIG_*`
  variables: it's never on a command line or written into the new repo. Later fetch/push use
  your normal git credentials (Git Credential Manager) as before.

**GitHub checks**
- In a repository whose remote (`origin`, else the first one) is on GitHub, with GitHub
  connected, a dot shows each commit's CI status: green passed, red failed, yellow running, grey
  skipped / neutral. Asked for the newest 50 commits, the local branches' tips and any commit you
  open in the drawer; a remote branch's tip only when you click it (its panel shows "Loading
  checks…" meanwhile, and the pull request line "Loading…" until the first answer). Not for the
  rest of the history.
- It merges GitHub Actions and other check runs with the older commit statuses (CircleCI,
  Jenkins, Vercel…): one failing check makes the commit red.
- Hover a dot (click to keep it open) for its checks, failing ones first, with their state, how
  long they took (or have been running) and a link to the run / logs that opens in your browser.
  The commit drawer lists the same checks under the author.
- Finished results are kept for the session; running ones are asked again about every 45 s
  while the window is visible. Other repositories, or GitHub not connected: nothing shows and
  nothing is asked. The token stays in the main process.
**Open in VS Code / terminal**
- Repository header: buttons for **Open in VS Code** (Ctrl+Shift+E), **Open in terminal**
  (Ctrl+Shift+T) and **Show in Explorer**; the same in the **Open** menu and on Home cards (⋯ or
  right-click).
- Right-click a file in the commit drawer or the working tree panel: **Open in VS Code** (the
  repository's window, at that file) or **Show in Explorer**. Right-click a line in the diff view:
  **Open in VS Code at line N** (`--goto file:N`; a deleted line goes to the line after it). Files
  that aren't in the working tree (deleted, or only in an old commit) have both disabled.
- WSL repositories open with the Remote - WSL form, `code --remote wsl+<distro> /linux/path`, and
  a Windows Terminal tab in that distro, `wt.exe -d <path> wsl.exe -d <distro> --cd /linux/path`.
  Windows repositories: `code D:\…` and a Windows Terminal tab with its Windows PowerShell profile
  (`-p`, since the default profile may be a WSL one that starts in `~`).
- **Open → Editor**: VS Code (`code`, default), Cursor, VS Code Insiders, Windsurf, or **Other…**
  (pick any editor program). **Open → Terminal**: Windows Terminal (default), Command Prompt or
  PowerShell, as a console window; WSL repositories get `wsl.exe` in it either way. Without
  Windows Terminal it falls back to the console window. Both remembered (`openIn` in
  `state.json`).
- An editor that isn't found says so (with how to put `code` on PATH). The usual install folders
  are also looked in, for when the app started before the editor was installed.
- Everything is started from the main process with argument arrays, never a shell command line:
  `code.cmd` is read and its `Code.exe` + `cli.js` run directly; console windows come from
  `cmd.exe /c start` with a fixed command line and the folder as the working directory (or, for
  WSL, in environment variables). Pages send only a path relative to their repository; it's
  checked to stay inside it.

**Opening repositories**
- Each opened repository gets its own server, started next to the files:
  `\\wsl.localhost\<distro>\…` → `wsl.exe -d <distro> -- python3 server.py`, a drive path like
  `D:\…` → `python server.py` with Git for Windows.
- The last 3 repositories you opened stay loaded, so going back to them from Home is instant and
  keeps scroll, selection, the commit message and an open conflict editor. Older ones are closed
  (their server stops) and reload in about a second when opened again.
- Closing a window stops its servers (their stdin closes and they exit): nothing keeps running.
  **New Window** (Ctrl+Shift+N) for side by side.
- `npm run dev` passes `--dev` to the servers: they restart on `.py` changes and pages reload on
  `web/` changes. Changes to `desktop/*` need **View → Restart App** (Ctrl+Alt+R).
- State (Home list, recent repos, window size) is in `%APPDATA%\evolve-graph\state.json`. The
  app used to be called git-graph: on first run its `%APPDATA%\git-graph\state.json` (Home list,
  integrations) is copied over. Its saved tokens were encrypted with git-graph's key (in that
  folder's `Local State`), so they're read with it once and saved again with evolve-graph's
  (`desktop/legacy-token.js`); one that still can't be read shows as not connected, with the
  site and email filled in for signing in again.
- Smoke test, on throwaway repositories (not your real ones):
  `wsl python3 tests/smoke_fixture.py /tmp/gg-smoke`, `python tests/smoke_fixture.py $env:TEMP\gg-smoke`, then
  `$env:GG_SMOKE="\\wsl.localhost\Ubuntu\tmp\gg-smoke\work;$env:TEMP\gg-smoke\work"; npx electron .`
  puts those repos on Home, waits for their cards, opens each, prints `SMOKE HOME …` (card text)
  and one `SMOKE OK … side=wsl|windows rows=…` line per repo (or `SMOKE FAIL` plus every console
  error), then quits with exit code 0 / 1. It doesn't touch your saved Home list. It also opens
  the Integrations and Clone dialogs and checks the commit drawer (opens on click, tree view lists
  the same files, Esc closes it); `GG_SMOKE_CLONE='url|parent|name;…'` additionally clones
  through the real Home API, and `GG_SMOKE_SHOT=<folder>` saves screenshots of the drawer.
  `SMOKE JIRA` checks the Jira tab, the branch name preview, My issues and Start work with
  made-up issues (nothing is sent to Jira and no branch is created); with the fixture it finds
  the CPQ-571 branch that's only on origin and suggests `…-2` for a new one.
  `SMOKE SENTRY` checks the Sentry tab, the Sentry view and the issue drawer with made-up issues
  (nothing is sent to Sentry; a message with HTML in it must stay text); `SMOKE SENTRY REPO` that
  each repository view has its pill.
  With Jira connected and a checked-out branch naming a real issue, `SMOKE JIRA REPO` reports
  the pill, the card and the summary prefill (and `GG_SMOKE_SHOT` saves the
  card, the Move to… menu and the ticket), and `SMOKE JIRA AFTER PUSH` runs the After Push move
  against Jira with the issue's own status as target, so nothing moves.

If `node_modules\electron\dist\electron.exe` is missing after `npm install`, run
`node node_modules/electron/install.js` (the postinstall script does this).

## Server + browser (no Electron)

From WSL:

```bash
python3 /mnt/d/projetos/evolve-graph/evolve-graph ~/cpq2            # opens http://localhost:7777
python3 /mnt/d/projetos/evolve-graph/evolve-graph ~/cpq2 --no-open  # just serve
python3 /mnt/d/projetos/evolve-graph/evolve-graph ~/cpq2 --dev      # auto restart / reload
```

Optional, to get `evolve-graph` (and `git graph`) anywhere in WSL:

```bash
mkdir -p ~/.local/bin && ln -s /mnt/d/projetos/evolve-graph/evolve-graph ~/.local/bin/evolve-graph
ln -s /mnt/d/projetos/evolve-graph/evolve-graph ~/.local/bin/git-graph   # git runs it as `git graph`
```

The page can also be installed from Chrome or Edge (**Install app** in the header). That
installed window still needs the server running; the Electron app doesn't.

## Test

```powershell
npm test             # both suites
npm run test:py      # API tests against throwaway repos, in WSL
npm run test:py:win  # the same tests with Windows Python + Git for Windows
npm run test:js      # graph layout, conflict parser, GitHub sign-in, pull requests and CI status, Jira (faked network), open-in command lines
```

## Layout

```
evolve-graph       CLI launcher (works through a symlink)
server.py          HTTP server + JSON API (all git calls live here)
web/index.html     page shell
web/style.css      styles, dark default + light via prefers-color-scheme
web/app.js         UI: virtualized commit list, sidebar, commit drawer, diff view, search, pull request badges + drawer
web/layout.js      lane algorithm (pure function, unit tested)
web/conflict.js    conflict-marker parser for the conflict editor (unit tested)
web/ci.js          GitHub CI status dots, check list popover and drawer section (desktop app only)
web/jira.*         Jira in the repository view: issue pill + card + ticket, branch panel, summary prefill, After Push (desktop only)
web/sentry.js      Sentry in the repository view: unresolved-issues pill, list and issue drawer (desktop only)
web/sentry-ui.*    a Sentry issue (list row, stack trace, request, breadcrumbs, tags, actions): Home's Sentry view and drawer and the repository view's (Home loads it as ../web/sentry-ui.js)
web/ticket.*       a Jira ticket (header, details, description, sub-tasks, links, comments, Move to…, HTML sanitizer): Home's ticket drawer and the repository view's (Home loads it as ../web/ticket.*)
web/diffview.js    diff view table: syntax colours (brackets by depth) and changed words on edited lines (unit tested)
web/markdown.js    small safe GitHub-flavoured Markdown renderer (pull request description preview; unit tested)
web/openin.js      desktop only: Open in VS Code / terminal / Explorer buttons and file menus
web/sw.js          service worker for the browser install (not used in Electron)
web/manifest.webmanifest, web/icon*.{svg,png}   icon: a seedling growing out of two commits
desktop/main.js    Electron main: windows, Home, repo views (one server each), status runs, menu
desktop/preload.js window.gitGraph (all pages), window.pullRequests, window.gitGraphCi, window.jiraApi and window.sentryApi (repository views) and window.homeApi (Home only) bridges
desktop/home.*     Home: views (repository cards, Jira issues + Start work, GitHub repositories and pull requests, Sentry issues), add / remove / reorder, Integrations, Clone
desktop/github.js  GitHub: device-flow sign-in, git's login, who am I, list repositories, pull requests: branch matching, create, search; commit checks (main process only)
desktop/sentry.js  Sentry: who am I + organizations (regions), projects, unresolved issues, issue + latest event, resolve / ignore, frame paths, project guess (main process only)
desktop/jira.js    Jira Cloud: who am I, my open issues, boards, tickets, branch names from a template, issue key of a branch, statuses, transitions (main process only)
desktop/updates.js updates of the installed app: checks, background download, restart (electron-updater; main process only)
desktop/open.js    Open in VS Code / terminal command lines for WSL and Windows repos (pure, unit tested)
desktop/launch.js  runs them: IPC open:*, the Open menu, editor + terminal settings (main process only)
desktop/start.*    welcome / loading / error screen
desktop/build/icon.ico
desktop/scripts/install-shortcut.ps1
scripts/make_icons.py   renders PNG + ICO icons (npm run icons)
tests/             test_server.py (unittest); layout, conflict, github, github-pulls, github-ci, ci-watch, legacy-token, envcheck, jira, sentry, open, updates, markdown, diffview .test.js (node:test)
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
- Quick switch between repositories (Ctrl+P) without going through Home
- Avatars (Gravatar or GitHub)
- Stash entries in the graph
- Side-by-side diff
- Compare two commits
- More actions: delete remote branch, checkout / cherry-pick / revert a commit, stage hunks
- File history and blame
