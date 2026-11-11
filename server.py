"""evolve-graph server: git JSON API + static web UI, bound to 127.0.0.1.

GET endpoints only read. POST endpoints (stage, unstage, commit, fetch, pull, push) change the
repository; they are disabled with --read-only.
"""
import argparse
import base64
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, 'web')
REPO = '.'
DEV = False
HASH_RE = re.compile(r'^[0-9a-fA-F]{4,64}$')
STATIC_RE = re.compile(r'^[\w.-]+$')
CTYPES = {'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
          '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png',
          '.webmanifest': 'application/manifest+json'}
TEXT_TYPES = ('text/', 'application/json', 'application/manifest+json', 'image/svg+xml')
US, RS = '\x1f', '\x1e'
MAX_DIFF = 4 * 1024 * 1024
API_VERSION = 8  # bump when the API changes; web/app.js checks it (API in app.js must match)
READ_ONLY = False
WRITE_LOCK = threading.Lock()  # one repository-changing git command at a time
GCM_PATHS = [  # Git Credential Manager from Git for Windows, reachable from WSL
    '/mnt/c/Program Files/Git/mingw64/bin/git-credential-manager.exe',
    '/mnt/c/Program Files/Git/mingw64/libexec/git-core/git-credential-manager.exe',
    '/mnt/c/Program Files/Git Credential Manager/git-credential-manager.exe',
    '/mnt/c/Program Files (x86)/Git Credential Manager/git-credential-manager.exe',
]
_empty_tree = None


class GitError(Exception):
    """A git command that changes the repo failed; the message is git's own output."""


# ---------------------------------------------------------------- git helpers

def git(*args, check=True):
    cmd = ['git', '-C', REPO, '-c', 'core.quotepath=off', '-c', 'log.showSignature=false', *args]
    r = subprocess.run(cmd, capture_output=True, stdin=subprocess.DEVNULL)
    if check and r.returncode != 0:
        raise RuntimeError(r.stderr.decode('utf-8', 'replace').strip() or 'git failed')
    return r.stdout.decode('utf-8', 'replace')


def empty_tree():
    global _empty_tree
    if _empty_tree is None:
        r = subprocess.run(['git', '-C', REPO, 'hash-object', '-t', 'tree', '--stdin'],
                           input=b'', capture_output=True)
        _empty_tree = r.stdout.decode().strip()
    return _empty_tree


def head():
    return git('rev-parse', '-q', '--verify', 'HEAD', check=False).strip() or None


def current_branch():
    return git('symbolic-ref', '--short', '-q', 'HEAD', check=False).strip() or None


def remotes():
    return [r for r in git('remote', check=False).split() if r]


def parse_decorations(d, rems):
    """Parse `%D` output ("HEAD -> main, origin/main, tag: v1") into typed refs."""
    refs = []
    for part in (p.strip() for p in d.split(',')):
        if not part:
            continue
        if part.startswith('HEAD -> '):
            n = part[8:]
            refs.append({'type': 'branch', 'name': n, 'short': n, 'current': True})
        elif part == 'HEAD':
            refs.append({'type': 'head', 'name': 'HEAD', 'short': 'HEAD'})
        elif part.startswith('tag: '):
            n = part[5:]
            refs.append({'type': 'tag', 'name': n, 'short': n})
        else:
            rem = next((r for r in rems if part.startswith(r + '/')), None)
            if rem:
                short = part[len(rem) + 1:]
                if short != 'HEAD':
                    refs.append({'type': 'remote', 'name': part, 'short': short, 'remote': rem})
            else:
                refs.append({'type': 'branch', 'name': part, 'short': part})
    return refs


def status_raw():
    return git('status', '--porcelain=v1', '-z', '--untracked-files=all', check=False)


def status_files(out=None):
    toks = (status_raw() if out is None else out).split('\0')
    files, i = [], 0
    while i < len(toks):
        t = toks[i]
        i += 1
        if len(t) < 4:
            continue
        x, y, path = t[0], t[1], t[3:]
        orig = None
        if x in 'RC' or y in 'RC':
            orig = toks[i] if i < len(toks) else None
            i += 1
        files.append({'x': x, 'y': y, 'path': path, 'orig': orig})
    return files


def changed_files(diff_args):
    """name-status + numstat for `git diff <diff_args>`, renames detected."""
    base = ['diff', '-M', '--no-color', '--no-ext-diff', '-z']
    toks = git(*base, '--name-status', *diff_args, check=False).split('\0')
    res, order, i = {}, [], 0
    while i < len(toks):
        st = toks[i]
        i += 1
        if not st:
            continue
        if st[0] in 'RC':
            old, new = toks[i], toks[i + 1] if i + 1 < len(toks) else ''
            i += 2
        else:
            old, new = None, toks[i] if i < len(toks) else ''
            i += 1
        res[new] = {'path': new, 'old': old, 'st': st[0], 'add': None, 'del': None, 'bin': False}
        order.append(new)
    toks = git(*base, '--numstat', *diff_args, check=False).split('\0')
    i = 0
    while i < len(toks):
        t = toks[i]
        i += 1
        parts = t.split('\t', 2)
        if len(parts) < 3:
            continue
        a, d, p = parts
        if p == '':  # rename: "a\td\t\0old\0new\0"
            p = toks[i + 1] if i + 1 < len(toks) else ''
            i += 2
        f = res.get(p)
        if f:
            f['bin'] = a == '-'
            f['add'] = None if a == '-' else int(a)
            f['del'] = None if d == '-' else int(d)
    return [res[p] for p in order]


def windows_gcm():
    if 'microsoft' not in platform.release().lower():
        return None
    return next((p for p in GCM_PATHS if os.path.isfile(p)), None)


def git_write(*args, stdin=None, timeout=120, network=False, literal=True):
    """Run a git command that changes the repo. Never prompts: fails with git's message instead.
    literal=False for commands with internal pathspecs that break under GIT_LITERAL_PATHSPECS
    (git stash -u leaves untracked files behind with it)."""
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_EDITOR='true')
    if literal:
        env['GIT_LITERAL_PATHSPECS'] = '1'
    pre = ['-c', 'core.quotepath=off']
    if network:
        gcm = windows_gcm()
        if gcm and not git('config', '--get-all', 'credential.helper', check=False).strip():
            # Repo in WSL with no credential helper: reuse the Windows login (no config change).
            # git only runs a helper as a path when the value starts with "/", and then passes it
            # through the shell: backslash-escape spaces and parentheses instead of quoting.
            pre += ['-c', 'credential.helper=' + re.sub(r'([^\w/.\-])', r'\\\1', gcm)]
        if 'GIT_SSH_COMMAND' not in env and not git('config', '--get', 'core.sshCommand', check=False).strip():
            env['GIT_SSH_COMMAND'] = 'ssh -o BatchMode=yes'  # fail instead of waiting for a passphrase
    try:
        r = subprocess.run(['git', '-C', REPO, *pre, *args], env=env, capture_output=True, timeout=timeout,
                           input=stdin, stdin=None if stdin is not None else subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise GitError(f'git {args[0]} did not finish within {timeout}s.')
    out = (r.stdout + r.stderr).decode('utf-8', 'replace').strip()
    if r.returncode:
        raise GitError(out or f'git {args[0]} failed (exit code {r.returncode}).')
    return out


def git_path(name):
    """Path of a file inside the git dir (handles worktrees)."""
    p = git('rev-parse', '--git-path', name, check=False).strip()
    return p if os.path.isabs(p) else os.path.join(REPO, p)


def repo_op():
    """The multi-step operation in progress, if any: merge, rebase or cherry-pick."""
    if os.path.exists(git_path('MERGE_HEAD')):
        return 'merge'
    if os.path.isdir(git_path('rebase-merge')) or os.path.isdir(git_path('rebase-apply')):
        return 'rebase'
    if os.path.exists(git_path('CHERRY_PICK_HEAD')):
        return 'cherry-pick'
    return None


def last_fetch():
    """Unix time of the last fetch/pull (FETCH_HEAD's mtime), or None if never."""
    try:
        return int(os.path.getmtime(git_path('FETCH_HEAD')))
    except OSError:
        return None


def read_git_file(name):
    try:
        with open(git_path(name), encoding='utf-8', errors='replace') as f:
            return f.read()
    except OSError:
        return ''


def first_parent_or_empty(h):
    parents = git('rev-list', '--parents', '-n1', h).split()[1:]
    return parents[0] if parents else empty_tree()


def web_fingerprint():
    try:
        return str(max(os.path.getmtime(os.path.join(WEB, f)) for f in os.listdir(WEB)))
    except (OSError, ValueError):
        return None


# ---------------------------------------------------------------- API

def api_state(q):
    h, br, st = head(), current_branch(), status_raw()
    refs = git('for-each-ref', '--format=%(refname) %(objectname)', check=False)
    fp = hashlib.sha1('|'.join([str(h), br or '', refs, st]).encode()).hexdigest()
    return {'repo': os.path.basename(REPO), 'path': REPO, 'head': h, 'branch': br,
            'dirty': len(status_files(st)), 'fp': fp, 'dev': web_fingerprint() if DEV else None,
            'readOnly': READ_ONLY, 'api': API_VERSION, 'op': repo_op(), 'lastFetch': last_fetch(),
            'remotes': remotes(), 'stashes': len(git('stash', 'list', '--format=%H', check=False).split())}


def api_log(q):
    limit = min(max(int(q.get('limit', 1500)), 1), 50000)
    skip = max(int(q.get('skip', 0)), 0)
    fmt = US.join(['%H', '%P', '%an', '%ae', '%at', '%D', '%s']) + RS
    # date-order (not topo-order): stale branch tips appear at their own date instead of
    # all at the top, which keeps the graph narrow.
    out = git('log', '--exclude=refs/stash', '--all', '--date-order', '--no-color',
              f'--format={fmt}', f'-n{limit + 1}', f'--skip={skip}', check=False)
    rems = remotes()
    commits = []
    for rec in out.split(RS):
        rec = rec.strip('\n')
        if not rec:
            continue
        f = rec.split(US)
        if len(f) < 7:
            continue
        commits.append({'h': f[0], 'p': f[1].split(), 'an': f[2], 'ae': f[3],
                        't': int(f[4] or 0), 'refs': parse_decorations(f[5], rems),
                        's': US.join(f[6:])})
    return {'commits': commits[:limit], 'hasMore': len(commits) > limit}


def api_refs(q):
    fmt = US.join(['%(refname)', '%(objectname)', '%(*objectname)', '%(upstream:short)',
                   '%(upstream:track)', '%(HEAD)'])
    out = git('for-each-ref', f'--format={fmt}', 'refs/heads', 'refs/remotes', 'refs/tags',
              check=False)
    res = []
    for line in out.splitlines():
        f = line.split(US)
        if len(f) < 6:
            continue
        ref, obj, peeled, up, track, hd = f[:6]
        remote = None
        if ref.startswith('refs/heads/'):
            t, name = 'branch', ref[11:]
            short = name
        elif ref.startswith('refs/remotes/'):
            t, name = 'remote', ref[13:]
            remote, _, short = name.partition('/')
            if not short or short == 'HEAD':
                continue
        elif ref.startswith('refs/tags/'):
            t, name = 'tag', ref[10:]
            short = name
        else:
            continue
        ahead = re.search(r'ahead (\d+)', track)
        behind = re.search(r'behind (\d+)', track)
        res.append({'type': t, 'name': name, 'short': short, 'remote': remote,
                    'target': peeled or obj, 'upstream': up or None,
                    'ahead': int(ahead.group(1)) if ahead else 0,
                    'behind': int(behind.group(1)) if behind else 0,
                    'gone': 'gone' in track, 'current': hd == '*'})
    return res


def api_commit(q):
    h = q.get('h', '')
    if h == 'WIP':
        return wip_detail()
    if not HASH_RE.match(h):
        raise ValueError('bad hash')
    fmt = US.join(['%H', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%D', '%B'])
    f = git('show', '-s', '--no-color', f'--format={fmt}', h).split(US)
    parents = f[1].split()
    base = parents[0] if parents else empty_tree()
    return {'h': f[0], 'p': parents, 'an': f[2], 'ae': f[3], 'at': int(f[4]),
            'cn': f[5], 'ce': f[6], 'ct': int(f[7]), 'refs': parse_decorations(f[8], remotes()),
            'body': US.join(f[9:]).rstrip('\n'), 'files': changed_files([base, f[0]])}


def wip_detail():
    """Working tree split like `git status`: staged (index vs HEAD) and unstaged (tree vs index)."""
    h = head()
    staged = changed_files(['--cached'])
    unstaged = changed_files([])
    conflicted = set()
    for s in status_files():
        x, y = s['x'], s['y']
        if x == '?':
            unstaged.append({'path': s['path'], 'old': None, 'st': 'A', 'add': None, 'del': None,
                             'bin': False, 'untracked': True})
        elif 'U' in (x, y) or (x, y) in (('A', 'A'), ('D', 'D')):
            conflicted.add(s['path'])
    if conflicted:  # a conflicted file is listed once, as unstaged "U"
        staged = [f for f in staged if f['path'] not in conflicted]
        unstaged = [f for f in unstaged if f['path'] not in conflicted]
        unstaged += [{'path': p, 'old': None, 'st': 'U', 'add': None, 'del': None, 'bin': False}
                     for p in sorted(conflicted)]
    for f in staged:
        f['area'] = 'staged'
    for f in unstaged:
        f['area'] = 'unstaged'
    last = git('log', '-1', '--format=%B', check=False).strip() if h else ''
    op, op_title, op_msg = repo_op(), None, ''
    if op in ('merge', 'cherry-pick'):
        # git's prepared message, minus its "# Conflicts:" comment block
        op_msg = '\n'.join(l for l in read_git_file('MERGE_MSG').splitlines() if not l.startswith('#')).strip()
        op_title = op_msg.split('\n', 1)[0] if op_msg else op.capitalize()
    elif op == 'rebase':
        d = 'rebase-merge' if os.path.isdir(git_path('rebase-merge')) else 'rebase-apply'
        head_name = read_git_file(f'{d}/head-name').strip().replace('refs/heads/', '')
        onto = read_git_file(f'{d}/onto').strip()[:7]
        step, total = read_git_file(f'{d}/msgnum').strip(), read_git_file(f'{d}/end').strip()
        op_title = f'Rebasing {head_name or "HEAD"} onto {onto}' + (f' (commit {step} of {total})' if step and total else '')
    return {'wip': True, 'head': h, 'branch': current_branch(), 'readOnly': READ_ONLY,
            'staged': staged, 'unstaged': unstaged, 'lastMessage': last,
            'op': op, 'opTitle': op_title, 'opMessage': op_msg, 'conflicts': sorted(conflicted),
            'sides': conflict_sides() if op or conflicted else None}


def api_diff(q):
    h, path, old = q.get('h', ''), q.get('path', ''), q.get('old') or None
    if not path:
        raise ValueError('path required')
    paths = [path] + ([old] if old else [])
    diff = ['diff', '-M', '--no-color', '--no-ext-diff']
    if h == 'WIP':
        area = q.get('area')
        s = {s['path']: s for s in status_files()}.get(path)
        if s and s['x'] == '?':  # untracked: only paths git itself reported
            out = git(*diff, '--no-index', '--', '/dev/null', path, check=False)
        elif area == 'staged':
            out = git(*diff, '--cached', '--', *paths, check=False)
        elif area == 'unstaged':
            out = git(*diff, '--', *paths, check=False)
        elif head():
            out = git(*diff, 'HEAD', '--', *paths, check=False)
        else:
            out = git(*diff, '--cached', '--', *paths, check=False)
    else:
        if not HASH_RE.match(h):
            raise ValueError('bad hash')
        out = git(*diff, first_parent_or_empty(h), h, '--', *paths, check=False)
    return {'diff': out[:MAX_DIFF], 'truncated': len(out) > MAX_DIFF}


ROUTES = {'/api/state': api_state, '/api/log': api_log, '/api/refs': api_refs,
          '/api/commit': api_commit, '/api/diff': api_diff,
          '/api/merge-check': lambda q: api_merge_check(q),  # defined further down
          '/api/conflict': lambda q: api_conflict(q),
          '/api/stashes': lambda q: api_stashes(q)}


# ---------------------------------------------------------------- write API (POST)

def body_paths(b):
    paths = b.get('paths')
    if not isinstance(paths, list) or not paths or not all(isinstance(p, str) and p for p in paths):
        raise ValueError('paths must be a non-empty list of file paths')
    return paths


def post_stage(b):
    if b.get('all'):
        return git_write('add', '-A')
    paths = body_paths(b)
    known = set()
    for s in status_files():
        known.add(s['path'])
        if s['orig']:
            known.add(s['orig'])
    bad = next((p for p in paths if p not in known), None)
    if bad:
        raise ValueError(f'not a changed file: {bad}')
    return git_write('add', '-A', '--', *paths)  # -A also stages deletions


def post_unstage(b):
    # Only the index changes; the working tree is never touched.
    if head():
        if b.get('all'):
            return git_write('reset', '-q')
        return git_write('reset', '-q', 'HEAD', '--', *body_paths(b))
    if b.get('all'):  # no commits yet
        return git_write('rm', '-r', '-q', '--cached', '--', '.')
    return git_write('rm', '-q', '--cached', '--', *body_paths(b))


def post_commit(b):
    msg, amend, no_verify = b.get('message'), bool(b.get('amend')), bool(b.get('noVerify'))
    if not isinstance(msg, str) or not msg.strip():
        raise ValueError('commit message is empty')
    # --cleanup=whitespace keeps lines that start with "#" (e.g. "#123 fix ...")
    # --no-verify (only when the user ticks "Skip hooks") skips pre-commit and commit-msg hooks
    out = git_write('commit', '-F', '-', '--cleanup=whitespace', *(['--amend'] if amend else []),
                    *(['--no-verify'] if no_verify else []),
                    stdin=msg.encode('utf-8'), timeout=600)  # hooks may take a while
    return {'output': out, 'head': head()}


def post_fetch(b):
    return git_write('fetch', '--all', '--prune', network=True, timeout=300)


PULL_MODES = {'ff': ['--ff-only'], 'merge': ['--no-rebase', '--no-edit'], 'rebase': ['--rebase']}


def post_pull(b):
    mode = b.get('mode', 'ff')
    if mode not in PULL_MODES:
        raise ValueError('mode must be ff, merge or rebase')
    br = current_branch()
    if not br:
        raise GitError('Not on a branch (detached HEAD), nothing to pull into.')
    remote = git('config', '--get', f'branch.{br}.remote', check=False).strip()
    merge = git('config', '--get', f'branch.{br}.merge', check=False).strip()
    if not remote or not merge:
        raise GitError(f'Branch "{br}" has no upstream to pull from.\n\n'
                       'Push it first (Push sets the upstream), or set one in a terminal:\n'
                       f'  git branch --set-upstream-to=origin/{br}')
    upstream = f'{remote}/{merge[11:] if merge.startswith("refs/heads/") else merge}'
    gone = (f'The upstream branch {upstream} no longer exists on the remote. It was deleted, '
            'often after its pull request was merged, so there is nothing to pull.\n\n'
            'Switch to another branch, or Push to publish this branch again.')
    if remote != '.' and not git('rev-parse', '-q', '--verify', '@{u}', check=False).strip():
        raise GitError(gone)  # already known locally (fetch --prune removed the tracking ref)
    try:
        return git_write('pull', *PULL_MODES[mode], network=True, timeout=300)
    except GitError as e:
        if 'no such ref was fetched' in str(e):  # deleted on the remote since our last fetch
            raise GitError(gone + '\n\ngit said:\n' + str(e))
        raise


def push_remote(branch):
    for key in (f'branch.{branch}.pushRemote', 'remote.pushDefault'):
        v = git('config', '--get', key, check=False).strip()
        if v:
            return v
    rems = remotes()
    return 'origin' if 'origin' in rems else (rems[0] if rems else None)


def post_push(b):
    br = current_branch()
    if not br:
        raise GitError('Not on a branch (detached HEAD), nothing to push.')
    if git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}', check=False).strip():
        return git_write('push', network=True, timeout=300)
    remote = push_remote(br)
    if not remote:
        raise GitError('This repository has no remote to push to.')
    if not b.get('setUpstream'):  # the UI asks first, then calls again with setUpstream
        return {'needsUpstream': True, 'remote': remote, 'branch': br}
    return git_write('push', '-u', remote, br, network=True, timeout=300)


def ref_hash(ref):
    return git('rev-parse', '-q', '--verify', ref, check=False).strip()


def local_branch(b, key='branch'):
    name = b.get(key)
    if not isinstance(name, str) or not name or name.startswith('-') or not ref_hash(f'refs/heads/{name}'):
        raise ValueError(f'no local branch named {name!r}')
    return name


def post_checkout(b):
    """{branch} switches to a local branch. {remote: 'origin/x'} checks out x, creating a local
    branch that tracks origin/x if there isn't one. Uncommitted changes are carried over when git
    can; if they would be overwritten git refuses and nothing changes."""
    if 'branch' in b:
        return git_write('switch', local_branch(b))
    rname = b.get('remote')
    if not isinstance(rname, str) or rname.startswith('-') or not ref_hash(f'refs/remotes/{rname}'):
        raise ValueError(f'no remote branch named {rname!r}')
    rem = next((r for r in sorted(remotes(), key=len, reverse=True) if rname.startswith(r + '/')), None)
    if not rem:
        raise ValueError(f'unknown remote in {rname!r}')
    local = rname[len(rem) + 1:]
    if ref_hash(f'refs/heads/{local}'):
        up = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', f'{local}@{{u}}', check=False).strip()
        if up != rname:
            raise GitError(f'A local branch "{local}" already exists'
                           + (f' and tracks {up}.' if up else ' and has no upstream.')
                           + f'\n\nCheck out "{local}" instead, or rename it first.')
        return git_write('switch', local)
    return git_write('switch', '-c', local, '--track', rname)


def post_ff(b):
    """Fast-forward a local branch that is NOT checked out to its upstream, without switching."""
    name = local_branch(b)
    if name == current_branch():
        raise GitError(f'"{name}" is checked out: use Pull instead.')
    remote = git('config', '--get', f'branch.{name}.remote', check=False).strip()
    merge = git('config', '--get', f'branch.{name}.merge', check=False).strip()
    if not remote or not merge:
        raise GitError(f'Branch "{name}" has no upstream to update from.')
    if remote == '.':
        raise GitError(f'Branch "{name}" tracks a local branch; check it out and merge instead.')
    try:  # without a leading "+" git only accepts a fast-forward
        return git_write('fetch', remote, f'{merge}:refs/heads/{name}', network=True, timeout=300)
    except GitError as e:
        if 'non-fast-forward' in str(e) or '[rejected]' in str(e):
            raise GitError(f'"{name}" and its upstream have diverged, so it can\'t be fast-forwarded.\n\n'
                           'Check it out and Pull with merge or rebase.\n\ngit said:\n' + str(e))
        raise


def post_delete_branch(b):
    """Delete a local branch (never the checked-out one). Without {force} it uses `git branch -d`,
    which refuses unmerged work; the result then says how many commits only that branch has, so
    the UI can ask before retrying with {force: true} (`-D`). The remote copy is never touched."""
    name = local_branch(b)
    if name == current_branch():
        raise GitError(f'"{name}" is checked out. Switch to another branch before deleting it.')
    tip = ref_hash(f'refs/heads/{name}')
    if not b.get('force'):
        try:
            git_write('branch', '-d', name)
        except GitError as e:
            if 'not fully merged' not in str(e):
                raise
            # commits reachable only from this branch (--exclude takes the bare name with --branches)
            only = int(git('rev-list', '--count', f'refs/heads/{name}', '--not',
                           f'--exclude={name}', '--branches', '--remotes', '--tags',
                           check=False).strip() or 0)
            return {'needsForce': True, 'branch': name, 'unique': only, 'tip': tip}
    else:
        git_write('branch', '-D', name)
    # the tip lets you bring it back: git branch <name> <tip>
    return {'output': f'Deleted branch {name} (was {tip[:7]})', 'tip': tip}


MERGE_MODES = {'default': [], 'no-ff': ['--no-ff'], 'ff-only': ['--ff-only']}


def conflicted_paths():
    return [s['path'] for s in status_files()
            if 'U' in (s['x'], s['y']) or (s['x'], s['y']) in (('A', 'A'), ('D', 'D'))]


def merge_source(b):
    """Validate {kind, name} of the branch to merge in; returns its full ref."""
    kind, name = b.get('kind'), b.get('name')
    if kind not in ('branch', 'remote') or not isinstance(name, str) or not name or name.startswith('-'):
        raise ValueError('kind must be branch or remote, with a branch name')
    full = ('refs/heads/' if kind == 'branch' else 'refs/remotes/') + name
    if not ref_hash(full):
        raise ValueError(f'no {kind} branch named {name!r}')
    return full


def git_ok(*args):
    """True when a git command exits 0 (for yes/no questions like merge-base --is-ancestor)."""
    return subprocess.run(['git', '-C', REPO, *args], capture_output=True, stdin=subprocess.DEVNULL).returncode == 0


def upstream_of_head():
    return git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}', check=False).strip() or None


def merge_check(b):
    """What merging {kind, name} into the current branch would do, and what blocks it.

    Failsafes: must be on a branch, no merge/rebase already running, no uncommitted changes to
    tracked files (untracked files are fine), and the current branch must not be behind its
    upstream (pull first), unless the branch being merged in IS that upstream."""
    full, name = merge_source(b), b.get('name')
    cur, blockers = current_branch(), []
    if not cur:
        blockers.append('Not on a branch (detached HEAD). Check out the branch to merge into first.')
    elif b.get('kind') == 'branch' and name == cur:
        blockers.append(f'"{name}" is the current branch. Pick another branch to merge into it.')
    op = repo_op()
    if op:
        blockers.append(f'A {op} is already in progress. Finish or abort it first.')
    dirty = [s['path'] for s in status_files() if s['x'] != '?']
    if dirty:
        blockers.append(f'You have uncommitted changes in {len(dirty)} file{"s" if len(dirty) != 1 else ""} '
                        '(e.g. ' + ', '.join(dirty[:3]) + '). Commit or stash them first.')
    up, behind = upstream_of_head() if cur else None, 0
    if up and ref_hash(f'refs/remotes/{up}') and up != name:
        behind = int(git('rev-list', '--count', 'HEAD..@{u}', check=False).strip() or 0)
        if behind:
            blockers.append(f'{cur} is {behind} commit{"s" if behind != 1 else ""} behind {up}. '
                            f'Pull first, so the merge starts from the latest {cur}.')
    incoming = int(git('rev-list', '--count', f'HEAD..{full}', check=False).strip() or 0)
    return {
        'current': cur, 'source': name, 'incoming': incoming, 'upstream': up, 'behind': behind,
        'subjects': git('log', '--format=%s', '-n8', f'HEAD..{full}', check=False).splitlines(),
        'fastForward': incoming > 0 and git_ok('merge-base', '--is-ancestor', 'HEAD', full),
        'upToDate': incoming == 0, 'blockers': blockers,
    }


def api_merge_check(q):
    return merge_check(q)


def post_merge(b):
    """Merge a local or remote-tracking branch into the current branch, after merge_check's
    failsafes. Conflicts are not an error: the merge stays in progress and the result lists
    the conflicted files."""
    mode = b.get('mode', 'default')
    if mode not in MERGE_MODES:
        raise ValueError('mode must be default, no-ff or ff-only')
    check = merge_check(b)
    if check['blockers']:
        raise GitError('\n\n'.join(check['blockers']))
    if check['upToDate']:
        return f'{check["current"]} already contains everything in {check["source"]}.'
    name = b['name']
    args = ['merge', '--no-edit', *MERGE_MODES[mode], *(['--no-verify'] if b.get('noVerify') else []), name]
    try:
        return git_write(*args, timeout=600)
    except GitError as e:
        if repo_op() == 'merge':  # stopped on conflicts; the user resolves them, then commits
            return {'conflicts': conflicted_paths(), 'output': str(e)}
        raise


MAX_CONFLICT_FILE = 2 * 1024 * 1024
MARKER_RE = re.compile(r'^(<{7}|>{7})( |$)', re.M)


def conflict_stages(path):
    """Index stages present for a conflicted path: 1 base, 2 ours (HEAD), 3 theirs."""
    out = git('ls-files', '-u', '-z', '--', f':(literal){path}', check=False)
    return sorted({int(rec.split('\t', 1)[0].split()[2]) for rec in out.split('\0') if '\t' in rec})


def conflicted_path(b):
    path = b.get('path')
    if not isinstance(path, str) or path not in conflicted_paths():
        raise ValueError(f'not a conflicted file: {path!r}')
    return path


def worktree_file(path):
    """Absolute path of a repo file, refusing anything outside the repo or behind a symlink."""
    root = os.path.realpath(REPO)
    full = os.path.join(root, path)
    if os.path.islink(full) or not os.path.realpath(full).startswith(root + os.sep):
        raise ValueError(f'refusing to edit {path!r} (outside the repository or a symlink)')
    return full


def conflict_sides():
    """Who "ours" and "theirs" are right now. In a rebase they are the other way round from a
    merge: ours is the branch being rebased onto, theirs is your commit being replayed."""
    op = repo_op()
    if op == 'rebase':
        d = 'rebase-merge' if os.path.isdir(git_path('rebase-merge')) else 'rebase-apply'
        onto = read_git_file(f'{d}/onto').strip()[:7]
        return {'ours': {'name': f'upstream ({onto})' if onto else 'upstream', 'short': 'upstream'},
                'theirs': {'name': 'your commit', 'short': 'yours'}}
    cur = current_branch() or 'HEAD'
    if op is None:  # conflicts without a merge: a stash that didn't apply cleanly
        return {'ours': {'name': cur, 'short': 'yours'}, 'theirs': {'name': 'stash', 'short': 'stash'}}
    if op == 'cherry-pick':
        theirs = 'commit ' + read_git_file('CHERRY_PICK_HEAD').strip()[:7]
    else:
        m = re.match(r"Merge (?:remote-tracking )?branch(?:es)? '([^']+)'", read_git_file('MERGE_MSG'))
        theirs = m.group(1) if m else 'commit ' + read_git_file('MERGE_HEAD').strip()[:7]
    return {'ours': {'name': cur, 'short': 'yours'}, 'theirs': {'name': theirs, 'short': 'incoming'}}


def api_conflict(q):
    """A conflicted file for the editor: its current text (with git's markers) and which sides
    exist. Binary, huge or non-UTF-8 files come back without text: pick a side instead."""
    path = conflicted_path(q)
    full = worktree_file(path)
    res = {'path': path, 'stages': conflict_stages(path), 'sides': conflict_sides(),
           'text': None, 'binary': False, 'tooBig': False, 'missing': not os.path.isfile(full)}
    if not res['missing']:
        if os.path.getsize(full) > MAX_CONFLICT_FILE:
            res['tooBig'] = True
        else:
            with open(full, 'rb') as f:
                data = f.read()
            try:
                if b'\0' in data:
                    raise UnicodeDecodeError('utf-8', data, 0, 1, 'NUL byte')
                res['text'] = data.decode('utf-8')
            except UnicodeDecodeError:
                res['binary'] = True
    return res


def post_resolve(b):
    """Resolve a whole file with one side's version ({side: ours|theirs}), and stage it.
    If that side deleted the file, resolving with it deletes the file."""
    path, side = conflicted_path(b), b.get('side')
    if side not in ('ours', 'theirs'):
        raise ValueError('side must be ours or theirs')
    if (2 if side == 'ours' else 3) in conflict_stages(path):
        git_write('checkout', f'--{side}', '--', path)
        return git_write('add', '--', path)
    return git_write('rm', '-q', '--', path)


def post_resolve_content(b):
    """Save the editor's merged text for a conflicted file and stage it (marks it resolved)."""
    path, content = conflicted_path(b), b.get('content')
    if not isinstance(content, str):
        raise ValueError('content must be text')
    if MARKER_RE.search(content):
        raise ValueError('The file still contains conflict markers (<<<<<<< or >>>>>>>). Resolve every block first.')
    with open(worktree_file(path), 'w', encoding='utf-8', newline='') as f:  # keep the file's own line endings
        f.write(content)
    return git_write('add', '--', path)


# ---------------------------------------------------------------- stash

def api_stashes(q):
    out = git('stash', 'list', '--format=%gd' + US + '%H' + US + '%ct' + US + '%gs', check=False)
    res = []
    for line in out.splitlines():
        f = line.split(US)
        if len(f) == 4:
            res.append({'ref': f[0], 'index': len(res), 'h': f[1], 't': int(f[2] or 0), 'msg': f[3]})
    return res


def stash_ref(b):
    """stash@{n}, after checking it still points at the stash the UI showed (indexes shift)."""
    i, h = b.get('index'), b.get('h')
    if not isinstance(i, int) or i < 0 or not isinstance(h, str) or not HASH_RE.match(h):
        raise ValueError('index and h of a stash are required')
    ref = f'stash@{{{i}}}'
    if ref_hash(ref) != h:
        raise GitError('The stash list changed. Refresh and try again.')
    return ref


def post_stash(b):
    """Stash all changes, untracked files included, so the working tree is clean afterwards."""
    if repo_op():
        raise GitError(f'A {repo_op()} is in progress. Finish or abort it first.')
    if conflicted_paths():
        raise GitError('Resolve the conflicted files first.')
    msg = b.get('message')
    args = ['stash', 'push', '--include-untracked']
    if isinstance(msg, str) and msg.strip():
        args += ['-m', msg.strip()]
    out = git_write(*args, literal=False)
    if 'No local changes to save' in out:
        raise GitError('There are no changes to stash.')
    return out


def post_stash_apply(b):
    """Apply ({pop: true}: apply and drop) a stash. Conflicts leave the files to resolve and the
    stash is kept (git never drops a stash that didn't apply cleanly)."""
    ref = stash_ref(b)
    if repo_op():
        raise GitError(f'A {repo_op()} is in progress. Finish or abort it first.')
    try:
        # without --index: staged changes come back unstaged, but it rarely refuses to apply
        return git_write('stash', 'pop' if b.get('pop') else 'apply', ref, literal=False)
    except GitError as e:
        if 'conflict' in str(e).lower() and conflicted_paths():
            return {'conflicts': conflicted_paths(), 'output': str(e)}
        if 'could not restore untracked' in str(e) or 'already exists' in str(e):
            raise GitError(str(e) + '\n\nSome files from the stash already exist in the working tree. '
                           'Move or delete them (or commit first), then apply again.')
        raise


def post_stash_drop(b):
    return git_write('stash', 'drop', stash_ref(b), literal=False)


# ---------------------------------------------------------------- create branch, discard

def post_branch(b):
    """Create a branch at {from} (a commit hash; default HEAD); {checkout} switches to it."""
    name, start = b.get('name'), b.get('from') or 'HEAD'
    if not isinstance(name, str) or not name.strip():
        raise ValueError('branch name is empty')
    name = name.strip()
    if name.startswith('-') or git('check-ref-format', '--branch', name, check=False).strip() != name:
        raise ValueError(f'"{name}" is not a valid branch name (no spaces, "..", "~", "^", ":", "?", "*" or "[")')
    if ref_hash(f'refs/heads/{name}'):
        raise GitError(f'A branch named "{name}" already exists.')
    if start != 'HEAD' and not (isinstance(start, str) and HASH_RE.match(start) and ref_hash(start + '^{commit}')):
        raise ValueError('from must be a commit hash')
    if b.get('checkout'):
        return git_write('switch', '-c', name, start)
    return git_write('branch', name, start)


def post_discard(b):
    """Throw away uncommitted changes of {paths} (or {all}): back to HEAD, staged and unstaged.
    Untracked files are deleted, newly added files removed. Conflicted files are refused (use the
    conflict tools or Abort). Only paths `git status` reports are touched."""
    if repo_op():
        raise GitError(f'A {repo_op()} is in progress. Use Abort instead of discarding.')
    status = {s['path']: s for s in status_files()}
    paths = list(status) if b.get('all') else body_paths(b)
    bad = next((p for p in paths if p not in status), None)
    if bad:
        raise ValueError(f'not a changed file: {bad}')
    conflicts = set(conflicted_paths())
    if conflicts & set(paths):
        raise GitError('Conflicted files can\'t be discarded here: resolve them or keep one side.')
    untracked = [p for p in paths if status[p]['x'] == '?']
    added = [p for p in paths if status[p]['x'] == 'A']
    tracked = [p for p in paths if p not in untracked and p not in added]
    renamed_from = [status[p]['orig'] for p in tracked if status[p]['orig']]
    if untracked:
        git_write('clean', '-f', '-q', '--', *untracked)
    if added:
        git_write('rm', '-f', '-q', '--', *added)
    if tracked:
        git_write('restore', '--source=HEAD', '--staged', '--worktree', '--', *tracked, *renamed_from)
    return f'Discarded changes in {len(paths)} file{"s" if len(paths) != 1 else ""}'


def post_abort(b):
    """Abort the merge or rebase in progress (back to how things were before it started)."""
    op = repo_op()
    if op == 'merge':
        return git_write('merge', '--abort')
    if op == 'rebase':
        return git_write('rebase', '--abort')
    if op == 'cherry-pick':
        return git_write('cherry-pick', '--abort')
    raise GitError('No merge or rebase in progress.')


def post_continue(b):
    """Continue a rebase after its conflicts are resolved and staged (merges finish with Commit)."""
    if repo_op() != 'rebase':
        raise GitError('No rebase in progress. A merge is finished by committing.')
    if conflicted_paths():
        raise GitError('Some files still have conflicts. Resolve them and stage them first.')
    try:
        return git_write('rebase', '--continue', timeout=600)
    except GitError as e:
        if repo_op() == 'rebase':  # the next commit conflicted too
            return {'conflicts': conflicted_paths(), 'output': str(e)}
        raise


POSTS = {'/api/stage': post_stage, '/api/unstage': post_unstage, '/api/commit': post_commit,
         '/api/fetch': post_fetch, '/api/pull': post_pull, '/api/push': post_push,
         '/api/checkout': post_checkout, '/api/ff': post_ff, '/api/merge': post_merge,
         '/api/abort': post_abort, '/api/continue': post_continue,
         '/api/delete-branch': post_delete_branch, '/api/resolve': post_resolve,
         '/api/resolve-content': post_resolve_content, '/api/stash': post_stash,
         '/api/stash-apply': post_stash_apply, '/api/stash-drop': post_stash_drop,
         '/api/branch': post_branch, '/api/discard': post_discard}


# ---------------------------------------------------------------- HTTP

def host_ok(host):
    host = (host or '').strip().lower()
    name = host[:host.find(']') + 1] if host.startswith('[') else host.rsplit(':', 1)[0]
    return name in ('127.0.0.1', 'localhost', '[::1]')


def origin_ok(origin):
    return urlparse(origin).hostname in ('127.0.0.1', 'localhost', '::1')


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype='application/json'):
        if isinstance(body, (dict, list)):
            body = json.dumps(body)
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype + ('; charset=utf-8' if ctype.startswith(TEXT_TYPES) else ''))
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(body)

    def static(self, name):
        # Served from disk on every request, so UI edits show up on browser refresh.
        path = os.path.join(WEB, name)
        if not STATIC_RE.match(name) or not os.path.isfile(path):
            return self.send(404, {'error': 'not found'})
        with open(path, 'rb') as fh:
            self.send(200, fh.read(), CTYPES.get(os.path.splitext(name)[1], 'application/octet-stream'))

    def do_GET(self):
        try:
            if not host_ok(self.headers.get('Host')):  # blocks DNS rebinding
                return self.send(403, {'error': 'forbidden host'})
            u = urlparse(self.path)
            fn = ROUTES.get(u.path)
            if not fn:
                return self.static(u.path.lstrip('/') or 'index.html')
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            try:
                self.send(200, fn(q))
            except ValueError as e:
                self.send(400, {'error': str(e)})
            except Exception as e:
                self.send(500, {'error': str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        try:
            # Other websites can send POSTs to 127.0.0.1. They can't set a custom header without
            # a CORS preflight, which this server never approves, and their Origin won't match.
            origin = self.headers.get('Origin')
            if (not host_ok(self.headers.get('Host')) or (origin and not origin_ok(origin))
                    or self.headers.get('X-Git-Graph') != '1'):
                return self.send(403, {'error': 'forbidden'})
            fn = POSTS.get(urlparse(self.path).path)
            if not fn:
                return self.send(404, {'error': 'not found'})
            if READ_ONLY:
                return self.send(403, {'error': 'evolve-graph was started with --read-only'})
            n = int(self.headers.get('Content-Length') or 0)
            if n > 1 << 20:
                return self.send(413, {'error': 'request too large'})
            try:
                body = json.loads(self.rfile.read(n) or b'{}')
                if not isinstance(body, dict):
                    raise ValueError
            except ValueError:
                return self.send(400, {'error': 'body must be a JSON object'})
            if not WRITE_LOCK.acquire(blocking=False):
                return self.send(409, {'error': 'Another git operation is still running.'})
            try:
                res = fn(body)
            except ValueError as e:
                return self.send(400, {'error': str(e)})
            except GitError as e:
                return self.send(409, {'error': str(e)})
            except Exception as e:
                return self.send(500, {'error': str(e)})
            finally:
                WRITE_LOCK.release()
            self.send(200, {'ok': True, **(res if isinstance(res, dict) else {'output': res})})
        except (BrokenPipeError, ConnectionResetError):
            pass


# ---------------------------------------------------------------- main

def open_browser(url):
    try:
        if 'microsoft' in platform.release().lower():  # WSL: open the Windows browser
            subprocess.Popen(['explorer.exe', url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
        else:
            webbrowser.open(url)
    except Exception:
        pass


def watch_and_restart(argv):
    """Dev mode: re-exec the process when any .py file in the project changes."""
    def mtimes():
        return {f: os.path.getmtime(os.path.join(HERE, f))
                for f in os.listdir(HERE) if f.endswith('.py')}
    before = mtimes()
    while True:
        time.sleep(0.7)
        try:
            now = mtimes()
        except OSError:
            continue
        if now != before:
            print('evolve-graph: server code changed, restarting', flush=True)
            args = [a for a in argv if a != '--no-open'] + ['--no-open']
            os.execv(sys.executable, [sys.executable] + args)


def exit_on_stdin_eof():
    # os.read, not sys.stdin: a thread blocked inside sys.stdin holds its buffer lock and
    # makes a normal interpreter shutdown abort with "could not acquire lock for <stdin>".
    try:
        while os.read(0, 4096):
            pass
    except OSError:
        pass
    os._exit(0)


def repo_status(path, fetch=False):
    """Summary of one repository for the desktop Home screen (no server needed).
    With fetch=True it runs `git fetch --all --prune` first. `path` is echoed back unchanged."""
    global REPO
    r = subprocess.run(['git', '-C', path, 'rev-parse', '--show-toplevel'],
                       capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if r.returncode:
        return {'path': path, 'ok': False,
                'error': 'Not a git repository' if os.path.isdir(path) else 'Folder not found'}
    REPO = r.stdout.strip()
    res = {'path': path, 'ok': True}
    if fetch:
        try:
            git_write('fetch', '--all', '--prune', network=True, timeout=300)
        except GitError as e:
            res['fetchError'] = str(e).strip().splitlines()[-1][:300]
    br, h = current_branch(), head()
    up = upstream_of_head() if br else None
    ahead = behind = 0
    gone = bool(up) and not ref_hash(f'refs/remotes/{up}')
    if up and not gone:
        counts = git('rev-list', '--left-right', '--count', 'HEAD...@{u}', check=False).split()
        if len(counts) == 2:
            ahead, behind = int(counts[0]), int(counts[1])
    last = git('log', '-1', '--format=%s' + US + '%ct' + US + '%an', check=False).strip().split(US) if h else []
    rems = remotes()
    rem = 'origin' if 'origin' in rems else (rems or [None])[0]
    res.update({
        'remote': git('remote', 'get-url', rem, check=False).strip() or None if rem else None,  # Home's GitHub view
        'branch': br, 'head': h, 'upstream': up, 'gone': gone, 'ahead': ahead, 'behind': behind,
        'dirty': len(status_files()), 'conflicts': len(conflicted_paths()), 'op': repo_op(),
        'lastFetch': last_fetch(), 'stashes': len(git('stash', 'list', '--format=%H', check=False).split()),
        'last': {'subject': last[0], 't': int(last[1] or 0), 'author': last[2]} if len(last) == 3 else None,
    })
    return res


# remote URLs (https, ssh, git, scp-style user@host:path) or an absolute local path
CLONE_URL_RE = re.compile(r'^(https?://|ssh://|git://|file://|[\w.-]+@[\w.-]+:|/|[A-Za-z]:[\\/])[^\s]*$')


def clone_env(url, token):
    """Environment for `git clone`. Never prompts. A GitHub token (if any) is added as an HTTP
    header for https://github.com/ only, through GIT_CONFIG_* variables: it never appears in the
    command line, and nothing is written to the new repository's config."""
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_EDITOR='true')
    extra = []
    gcm = windows_gcm()
    if gcm and not subprocess.run(['git', 'config', '--global', '--get-all', 'credential.helper'],
                                  capture_output=True, stdin=subprocess.DEVNULL).stdout.strip():
        extra.append(('credential.helper', re.sub(r'([^\w/.\-])', r'\\\1', gcm)))  # WSL: reuse Windows login
    if token and url.startswith('https://github.com/'):
        basic = base64.b64encode(f'x-access-token:{token}'.encode()).decode()
        extra.append(('http.https://github.com/.extraheader', f'AUTHORIZATION: basic {basic}'))
    if 'GIT_SSH_COMMAND' not in env:
        env['GIT_SSH_COMMAND'] = 'ssh -o BatchMode=yes'
    n = int(env.get('GIT_CONFIG_COUNT') or 0)
    for i, (k, v) in enumerate(extra, n):
        env[f'GIT_CONFIG_KEY_{i}'], env[f'GIT_CONFIG_VALUE_{i}'] = k, v
    env['GIT_CONFIG_COUNT'] = str(n + len(extra))
    return env


def clone_cli(url, dest):
    """evolve-graph --clone URL DEST: clone with progress. Reads an optional token from the first
    line of stdin. Prints JSON lines: {"progress": "..."} then {"done": dest} or {"error": "..."}."""
    def emit(**kw):
        print(json.dumps(kw), flush=True)
    token = sys.stdin.readline().strip()
    if not CLONE_URL_RE.match(url) or url.startswith('-'):
        return emit(error=f'Not a repository URL: {url}')
    if os.path.exists(dest) and (not os.path.isdir(dest) or os.listdir(dest)):
        return emit(error=f'{dest} already exists and is not empty.')
    if not os.path.isdir(os.path.dirname(os.path.abspath(dest))):
        return emit(error=f'Folder not found: {os.path.dirname(dest)}')
    p = subprocess.Popen(['git', 'clone', '--progress', '--', url, dest], stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=clone_env(url, token))
    lines, buf, last = [], b'', 0.0
    while True:
        ch = p.stderr.read(1)
        if not ch:
            break
        if ch in b'\r\n':
            text = buf.decode('utf-8', 'replace').strip()
            buf = b''
            if text:
                lines = (lines + [text])[-20:]
                if time.time() - last > 0.15 or ch == b'\n':  # progress lines repeat many times a second
                    last = time.time()
                    emit(progress=text)
        else:
            buf += ch
    p.stdout.read()
    if p.wait() == 0:
        return emit(done=dest)
    if os.path.isdir(dest) and not os.listdir(dest):
        os.rmdir(dest)  # don't leave an empty folder behind
    msg = '\n'.join(l for l in lines if not l.startswith(('Receiving', 'Resolving', 'remote: Counting', 'remote: Compressing')))
    emit(error=msg or f'git clone failed (exit code {p.returncode}).')


def start_branch(path, name, base, fetch=False):
    """Start work on a branch (Jira "Start work"): create `name` from the newest `base` and switch
    to it. `base` is a branch name: origin/<base> is used when it exists (newest after a fetch),
    else the local branch; "origin/x" works too. The new branch tracks nothing, so the first
    Push publishes it under its own name. If `name` already exists it is only switched to.
    Uncommitted changes come along when they don't conflict (git refuses otherwise).
    Returns {ok, branch, base, existed[, fetchError]} or {ok: False, error}."""
    global REPO
    r = subprocess.run(['git', '-C', path, 'rev-parse', '--show-toplevel'],
                       capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if r.returncode:
        return {'ok': False, 'error': 'Not a git repository' if os.path.isdir(path) else 'Folder not found'}
    REPO = r.stdout.strip()
    res = {'ok': True, 'branch': name}
    try:
        if not name or name.startswith('-') or git('check-ref-format', '--branch', name, check=False).strip() != name:
            raise ValueError(f'"{name}" is not a valid branch name.')
        if repo_op():
            raise GitError(f'A {repo_op()} is in progress in this repository. Finish or abort it first.')
        if ref_hash(f'refs/heads/{name}'):
            res.update(existed=True, base=None)
            if current_branch() != name:
                git_write('switch', name)
            return res
        if fetch and remotes():
            try:
                git_write('fetch', '--all', '--prune', network=True, timeout=300)
            except GitError as e:
                res['fetchError'] = str(e).strip().splitlines()[-1][:300]
        rem = 'origin' if 'origin' in remotes() else (remotes() or [None])[0]
        if rem and ref_hash(f'refs/remotes/{rem}/{name}^{{commit}}'):
            # someone already pushed it: work on that one (tracking it), not a new one that would split from it
            git_write('switch', '--track', f'{rem}/{name}')
            res.update(existed='remote', base=f'{rem}/{name}')
            return res
        tries = [base] if base.startswith(tuple(f'{x}/' for x in remotes())) else []
        tries += [f'{rem}/{base}'] if rem else []
        start = next((t for t in tries if ref_hash(f'refs/remotes/{t}^{{commit}}')), None)
        if not start and ref_hash(f'refs/heads/{base}^{{commit}}'):
            start = base
        if not start:
            raise GitError(f'No branch "{base}" here' + (f' or on {rem}' if rem else '') + '.')
        git_write('switch', '--no-track', '-c', name, start)
        res.update(existed=False, base=start)
        return res
    except (GitError, ValueError) as e:
        return {'ok': False, 'error': str(e)}


def list_branches(path):
    """evolve-graph --branches REPO: local and remote branches, newest commit first (Start work)."""
    global REPO
    r = subprocess.run(['git', '-C', path, 'rev-parse', '--show-toplevel'],
                       capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if r.returncode:
        return {'ok': False, 'error': 'Not a git repository' if os.path.isdir(path) else 'Folder not found'}
    REPO = r.stdout.strip()
    local, remote = [], []
    out = git('for-each-ref', '--sort=-committerdate',
              '--format=%(refname)' + US + '%(committerdate:unix)' + US + '%(upstream:short)', 'refs/heads', 'refs/remotes')
    for line in out.splitlines():
        ref, t, up = (line.split(US) + ['', ''])[:3]
        if ref.startswith('refs/heads/'):
            local.append({'name': ref[11:], 't': int(t or 0), 'upstream': up or None})
        elif ref.startswith('refs/remotes/') and not ref.endswith('/HEAD'):
            remote.append({'name': ref[13:], 't': int(t or 0)})
    rems = remotes()
    return {'ok': True, 'current': current_branch(), 'local': local, 'remote': remote,
            'remote_name': 'origin' if 'origin' in rems else (rems or [None])[0]}


def list_remotes(path):
    """evolve-graph --remotes REPO: the remotes and their URLs (pull requests in the desktop app)."""
    global REPO
    r = subprocess.run(['git', '-C', path, 'rev-parse', '--show-toplevel'],
                       capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if r.returncode:
        return {'ok': False, 'error': 'Not a git repository' if os.path.isdir(path) else 'Folder not found'}
    REPO = r.stdout.strip()
    rems = remotes()
    return {'ok': True, 'remotes': [{'name': n, 'url': git('remote', 'get-url', n, check=False).strip()} for n in rems],
            'default': 'origin' if 'origin' in rems else (rems or [None])[0]}


def main(argv=None):
    global REPO, DEV, READ_ONLY
    argv = sys.argv if argv is None else argv
    if len(argv) == 4 and argv[1] == '--clone':
        return clone_cli(argv[2], argv[3])
    if len(argv) == 3 and argv[1] == '--branches':
        print(json.dumps(list_branches(argv[2])), flush=True)
        return
    if len(argv) == 3 and argv[1] == '--remotes':
        print(json.dumps(list_remotes(argv[2])), flush=True)
        return
    if len(argv) >= 5 and argv[1] == '--start-branch':
        # evolve-graph --start-branch REPO NAME BASE [--fetch]: print start_branch() as JSON and exit
        print(json.dumps(start_branch(argv[2], argv[3], argv[4], '--fetch' in argv[5:])), flush=True)
        return
    if len(argv) > 1 and argv[1] == '--status':
        # evolve-graph --status [--fetch] REPO...: print a JSON list of repo_status() and exit
        rest = argv[2:]
        fetch = '--fetch' in rest
        print(json.dumps([repo_status(p, fetch) for p in rest if p != '--fetch']), flush=True)
        return
    ap = argparse.ArgumentParser(prog='evolve-graph', description='Local commit graph viewer.')
    ap.add_argument('repo', nargs='?', default='.', help='repository path (default: cwd)')
    ap.add_argument('--port', type=int, default=7777)
    ap.add_argument('--no-open', action='store_true', help="don't open a browser")
    ap.add_argument('--dev', action='store_true',
                    help='restart on .py changes, auto-reload the page on web/ changes')
    ap.add_argument('--exit-with-stdin', action='store_true',
                    help='exit when stdin closes (used by the desktop app so the server '
                         'never outlives its window)')
    ap.add_argument('--read-only', action='store_true',
                    help='disable stage/commit/fetch/pull/push')
    a = ap.parse_args(argv[1:])
    READ_ONLY = a.read_only
    if a.exit_with_stdin:
        threading.Thread(target=exit_on_stdin_eof, daemon=True).start()
    # stdin=DEVNULL everywhere: on Windows, handing a child the stdin pipe that the
    # exit-with-stdin thread is blocked reading makes process creation hang.
    r = subprocess.run(['git', '-C', a.repo, 'rev-parse', '--show-toplevel'],
                       capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if r.returncode:
        sys.exit(f'evolve-graph: not a git repository: {os.path.abspath(a.repo)}')
    REPO, DEV = r.stdout.strip(), a.dev
    srv = None
    for port in ([0] if a.port == 0 else range(a.port, a.port + 20)):  # 0 = any free port
        try:
            srv = ThreadingHTTPServer(('127.0.0.1', port), Handler)
            break
        except OSError:
            continue
    if not srv:
        sys.exit('evolve-graph: no free port')
    port = srv.server_port
    url = f'http://localhost:{port}/'
    print(f'evolve-graph  {REPO}\n  -> {url}{"   [dev]" if DEV else ""}   (Ctrl+C to stop)', flush=True)
    if DEV:
        script = os.path.realpath(argv[0])
        restart = [script] + argv[1:] + ['--port', str(port)]  # keep the same port
        threading.Thread(target=watch_and_restart, args=(restart,), daemon=True).start()
    if not a.no_open:
        open_browser(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print()


if __name__ == '__main__':
    main()
