// Exposes a tiny API to pages (Home, the start screen and the evolve-graph UI). Pages get no Node access.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gitGraph', {
  desktop: true,
  home: () => ipcRenderer.invoke('gg:home'),
  openRepo: () => ipcRenderer.invoke('gg:open'),
  recent: () => ipcRenderer.invoke('gg:recent'),
  openRecent: p => ipcRenderer.invoke('gg:openRecent', p),
  restartServer: () => ipcRenderer.invoke('gg:restartServer'),
  report: info => ipcRenderer.send('gg:report', info),
  // Open in VS Code / terminal / Explorer: this repository, or a file in it (path as git reports it)
  openIn: (what, rel, line) => ipcRenderer.invoke('open:repo', what, rel, line),
  openInfo: rels => ipcRenderer.invoke('open:info', rels),
});

// Repository views: GitHub checks for commits ({ok, repo, results: {sha: {state, checks}}} or {off});
// hot: just-pushed branch tips, whose "no checks yet" is asked again sooner
contextBridge.exposeInMainWorld('gitGraphCi', {
  status: (shas, hot) => ipcRenderer.invoke('ci:status', shas, hot),
});

// Home screen only (main.js refuses these from repo pages)
contextBridge.exposeInMainWorld('homeApi', {
  list: () => ipcRenderer.invoke('home:list'),
  status: () => ipcRenderer.invoke('home:status'),
  open: p => ipcRenderer.invoke('home:open', p),
  openWindow: p => ipcRenderer.invoke('home:openWindow', p),
  add: () => ipcRenderer.invoke('home:add'),
  remove: p => ipcRenderer.invoke('home:remove', p),
  reveal: p => ipcRenderer.invoke('home:reveal', p),
  move: (p, to) => ipcRenderer.invoke('home:move', p, to),
  openIn: (p, what, rel, line) => ipcRenderer.invoke('open:home', p, what, rel, line),
  onRefresh: cb => ipcRenderer.on('home:refresh', () => cb()),
  // integrations: the GitHub token goes in once (connect) and never comes back out
  integrations: () => ipcRenderer.invoke('int:status'),
  githubConnect: token => ipcRenderer.invoke('int:github:connect', token),
  githubUseGit: () => ipcRenderer.invoke('int:github:useGit'),
  githubSetClientId: id => ipcRenderer.invoke('int:github:setClientId', id),
  githubDeviceStart: () => ipcRenderer.invoke('int:github:deviceStart'),
  githubDeviceCancel: () => ipcRenderer.invoke('int:github:deviceCancel'),
  onGithubDeviceDone: cb => ipcRenderer.on('int:github:deviceDone', (_, r) => cb(r)),
  githubDisconnect: () => ipcRenderer.invoke('int:github:disconnect'),
  githubRepos: fresh => ipcRenderer.invoke('int:github:repos', !!fresh),
  githubPulls: fresh => ipcRenderer.invoke('int:github:pulls', !!fresh),
  // Jira: the API token goes in once (connect) and never comes back out
  jiraConnect: creds => ipcRenderer.invoke('int:jira:connect', creds),
  jiraDisconnect: () => ipcRenderer.invoke('int:jira:disconnect'),
  jiraPrefs: prefs => ipcRenderer.invoke('int:jira:prefs', prefs),
  jiraIssues: fresh => ipcRenderer.invoke('jira:issues', !!fresh),
  jiraBranchName: (issue, template, max) => ipcRenderer.invoke('jira:branchName', issue, template, max),
  jiraStartDefaults: issue => ipcRenderer.invoke('jira:startDefaults', issue),
  jiraStart: opts => ipcRenderer.invoke('jira:start', opts),
  repoBranches: repo => ipcRenderer.invoke('jira:branches', repo),
  jiraIssue: key => ipcRenderer.invoke('jira:issue', key),
  jiraTransitions: key => ipcRenderer.invoke('jira:repo:transitions', key),
  jiraTransition: (key, id) => ipcRenderer.invoke('jira:repo:transition', key, id),
  jiraBoards: fresh => ipcRenderer.invoke('jira:boards', !!fresh),
  jiraBacklog: (board, fresh) => ipcRenderer.invoke('jira:backlog', board, !!fresh),
  // Sentry: the token goes in once (connect) and never comes back out
  sentryConnect: creds => ipcRenderer.invoke('int:sentry:connect', creds),
  sentryDisconnect: () => ipcRenderer.invoke('int:sentry:disconnect'),
  sentryOrg: slug => ipcRenderer.invoke('int:sentry:org', slug),
  sentryProjects: fresh => ipcRenderer.invoke('int:sentry:projects', !!fresh),
  sentryMap: (projectId, choice) => ipcRenderer.invoke('int:sentry:map', projectId, choice),
  sentryIssues: fresh => ipcRenderer.invoke('sentry:issues', !!fresh),
  sentryIssue: (id, fresh) => ipcRenderer.invoke('sentry:issue', id, !!fresh),
  sentrySetStatus: (id, action) => ipcRenderer.invoke('sentry:setStatus', id, action),
  // clone
  cloneDefaults: () => ipcRenderer.invoke('clone:defaults'),
  clonePickParent: start => ipcRenderer.invoke('clone:pickParent', start),
  clone: opts => ipcRenderer.invoke('clone:run', opts),
  onCloneProgress: cb => ipcRenderer.on('clone:progress', (_, text) => cb(text)),
  // setup checks (bottom bar): git / Python / WSL; the bar's height keeps repo views above it
  envCheck: fresh => ipcRenderer.invoke('env:check', !!fresh),
  envSeen: key => ipcRenderer.invoke('env:seen', key),
  envInset: px => ipcRenderer.invoke('env:inset', px),
  // updates of the installed app (bottom bar): {state, version, percent, error}, null when not installed
  updState: () => ipcRenderer.invoke('upd:state'),
  updRestart: () => ipcRenderer.invoke('upd:restart'),
  onUpd: cb => ipcRenderer.on('upd:changed', (_, s) => cb(s)),
});

// GitHub pull requests in repo views (branch badges, Create pull request); main.js refuses Home
contextBridge.exposeInMainWorld('pullRequests', {
  list: (refs, fresh) => ipcRenderer.invoke('pr:list', refs, !!fresh),
  defaults: ref => ipcRenderer.invoke('pr:defaults', ref),
  create: opts => ipcRenderer.invoke('pr:create', opts),
  compare: opts => ipcRenderer.invoke('pr:compare', opts),
});

// Jira in repository views (main.js answers only repo views): the checked-out branch's issue,
// status dots on branches, Move to…, and the After Push move
contextBridge.exposeInMainWorld('jiraApi', {
  info: () => ipcRenderer.invoke('jira:repo:info'),
  statuses: (branches, fresh) => ipcRenderer.invoke('jira:repo:statuses', branches, !!fresh),
  issue: (key, fresh) => ipcRenderer.invoke('jira:repo:issue', key, !!fresh),
  transitions: key => ipcRenderer.invoke('jira:repo:transitions', key),
  transition: (key, id) => ipcRenderer.invoke('jira:repo:transition', key, id),
  afterPush: branch => ipcRenderer.invoke('jira:repo:afterPush', branch),
});

// Sentry in repository views: the project's unresolved issues, an issue, resolve / ignore
contextBridge.exposeInMainWorld('sentryApi', {
  issues: fresh => ipcRenderer.invoke('sentry:repo:issues', !!fresh),
  issue: (id, fresh) => ipcRenderer.invoke('sentry:issue', id, !!fresh),
  setStatus: (id, action) => ipcRenderer.invoke('sentry:setStatus', id, action),
});
