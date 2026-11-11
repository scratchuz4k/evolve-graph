"""API tests against a throwaway repo. Run: python3 -m unittest discover tests"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402

# Same results in WSL and on Windows: Git for Windows enables CRLF conversion by default.
# (Applies to every git the tests and the server start; the user's own config is untouched.)
os.environ.update(GIT_CONFIG_COUNT='1', GIT_CONFIG_KEY_0='core.autocrlf', GIT_CONFIG_VALUE_0='false')


def sh(repo, *args):
    subprocess.run(['git', '-C', repo, *args], check=True, capture_output=True)


def write(repo, name, text):
    with open(os.path.join(repo, name), 'w', newline='') as f:  # exactly these bytes, no CRLF on Windows
        f.write(text)


class ApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.repo = tempfile.mkdtemp(prefix='evolve-graph-test-')
        r = cls.repo
        sh(r, 'init', '-q', '-b', 'main')
        sh(r, 'config', 'user.name', 'Test User')
        sh(r, 'config', 'user.email', 'test@example.com')
        sh(r, 'config', 'commit.gpgsign', 'false')
        write(r, 'a.txt', 'one\n')
        sh(r, 'add', '.')
        sh(r, 'commit', '-q', '-m', 'root commit')
        sh(r, 'tag', '-a', 'v1', '-m', 'release 1')
        sh(r, 'checkout', '-q', '-b', 'feature')
        write(r, 'b.txt', 'feature\n')
        sh(r, 'add', '.')
        sh(r, 'commit', '-q', '-m', 'feature work')
        sh(r, 'checkout', '-q', 'main')
        sh(r, 'mv', 'a.txt', 'renamed.txt')
        sh(r, 'commit', '-q', '-m', 'rename a')
        sh(r, 'merge', '-q', '--no-ff', 'feature', '-m', 'merge feature')
        write(r, 'renamed.txt', 'one\ntwo\n')   # unstaged change
        write(r, 'new.txt', 'brand new\n')      # untracked
        server.REPO = r
        server._empty_tree = None

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.repo, ignore_errors=True)

    def test_state(self):
        st = server.api_state({})
        self.assertEqual(st['branch'], 'main')
        self.assertEqual(st['dirty'], 2)
        self.assertEqual(len(st['fp']), 40)
        self.assertEqual(st['api'], server.API_VERSION)
        self.assertEqual(st['remotes'], server.remotes())  # names the remote in the fetch bar

    def test_page_and_server_api_versions_match(self):
        import re
        with open(os.path.join(server.WEB, 'app.js')) as f:
            page = int(re.search(r'const API = (\d+);', f.read()).group(1))
        self.assertEqual(page, server.API_VERSION)

    def test_log_order_parents_refs(self):
        log = server.api_log({})
        cs = log['commits']
        self.assertEqual([c['s'] for c in cs][0], 'merge feature')
        self.assertEqual(len(cs), 4)
        self.assertFalse(log['hasMore'])
        merge = cs[0]
        self.assertEqual(len(merge['p']), 2)
        self.assertIn({'type': 'branch', 'name': 'main', 'short': 'main', 'current': True}, merge['refs'])
        idx = {c['h']: i for i, c in enumerate(cs)}
        for i, c in enumerate(cs):  # children always before parents
            for p in c['p']:
                self.assertGreater(idx[p], i)
        root = cs[-1]
        self.assertIn('v1', [r['name'] for r in root['refs'] if r['type'] == 'tag'])

    def test_log_paging(self):
        a = server.api_log({'limit': '2'})
        b = server.api_log({'limit': '2', 'skip': '2'})
        self.assertTrue(a['hasMore'])
        self.assertFalse(b['hasMore'])
        hashes = [c['h'] for c in a['commits'] + b['commits']]
        self.assertEqual(hashes, [c['h'] for c in server.api_log({})['commits']])

    def test_refs(self):
        refs = {(r['type'], r['name']): r for r in server.api_refs({})}
        self.assertTrue(refs[('branch', 'main')]['current'])
        self.assertFalse(refs[('branch', 'feature')]['current'])
        root = server.api_log({})['commits'][-1]['h']
        self.assertEqual(refs[('tag', 'v1')]['target'], root)  # annotated tag peeled

    def test_commit_detail_rename_and_root(self):
        cs = server.api_log({})['commits']
        rename = next(c for c in cs if c['s'] == 'rename a')
        d = server.api_commit({'h': rename['h']})
        self.assertEqual(d['files'], [{'path': 'renamed.txt', 'old': 'a.txt', 'st': 'R',
                                       'add': 0, 'del': 0, 'bin': False}])
        root = server.api_commit({'h': cs[-1]['h']})
        self.assertEqual(root['p'], [])
        self.assertEqual([f['path'] for f in root['files']], ['a.txt'])
        self.assertEqual(root['files'][0]['st'], 'A')

    def test_wip(self):
        d = server.api_commit({'h': 'WIP'})
        self.assertEqual(d['staged'], [])
        files = {f['path']: f for f in d['unstaged']}
        self.assertEqual(files['renamed.txt']['st'], 'M')
        self.assertEqual(files['renamed.txt']['add'], 1)
        self.assertTrue(files['new.txt']['untracked'])
        self.assertEqual(d['lastMessage'], 'merge feature')

    def test_diffs(self):
        d = server.api_diff({'h': 'WIP', 'path': 'renamed.txt'})['diff']
        self.assertIn('+two', d)
        d = server.api_diff({'h': 'WIP', 'path': 'new.txt'})['diff']
        self.assertIn('+brand new', d)
        root = server.api_log({})['commits'][-1]['h']
        d = server.api_diff({'h': root, 'path': 'a.txt'})['diff']
        self.assertIn('+one', d)

    def test_bad_input(self):
        with self.assertRaises(ValueError):
            server.api_commit({'h': '--output=/tmp/x'})
        with self.assertRaises(ValueError):
            server.api_diff({'h': 'HEAD~1', 'path': 'a.txt'})
        with self.assertRaises(ValueError):
            server.api_diff({'h': 'WIP'})


class WriteTest(unittest.TestCase):
    """stage / unstage / commit / fetch / pull / push against a local bare 'origin'."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='evolve-graph-write-')
        self.origin = os.path.join(self.tmp, 'origin.git')
        self.repo = os.path.join(self.tmp, 'work')
        self.other = os.path.join(self.tmp, 'other')
        subprocess.run(['git', 'init', '-q', '--bare', '-b', 'main', self.origin], check=True)
        for path in (self.repo, self.other):
            subprocess.run(['git', 'clone', '-q', self.origin, path], check=True, capture_output=True)
            sh(path, 'config', 'user.name', 'Test User')
            sh(path, 'config', 'user.email', 'test@example.com')
            sh(path, 'config', 'commit.gpgsign', 'false')
            sh(path, 'checkout', '-q', '-B', 'main')
        write(self.repo, 'a.txt', 'one\n')
        sh(self.repo, 'add', '.')
        sh(self.repo, 'commit', '-q', '-m', 'first')
        sh(self.repo, 'push', '-q', '-u', 'origin', 'main')
        sh(self.other, 'pull', '-q', 'origin', 'main')
        sh(self.other, 'branch', '-q', '--set-upstream-to=origin/main')
        server.REPO = self.repo
        server.READ_ONLY = False

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def wip(self):
        d = server.api_commit({'h': 'WIP'})
        return [f['path'] for f in d['unstaged']], [f['path'] for f in d['staged']]

    def test_stage_unstage_commit(self):
        write(self.repo, 'a.txt', 'one\ntwo\n')
        write(self.repo, 'b.txt', 'bee\n')
        self.assertEqual(sorted(self.wip()[0]), ['a.txt', 'b.txt'])
        server.post_stage({'paths': ['b.txt']})
        self.assertEqual(self.wip(), (['a.txt'], ['b.txt']))
        d = server.api_diff({'h': 'WIP', 'path': 'b.txt', 'area': 'staged'})['diff']
        self.assertIn('+bee', d)
        server.post_unstage({'paths': ['b.txt']})
        self.assertEqual(self.wip()[1], [])
        server.post_stage({'all': True})
        self.assertEqual(sorted(self.wip()[1]), ['a.txt', 'b.txt'])
        r = server.post_commit({'message': '#12 add b\n\nbody line'})
        self.assertEqual(self.wip(), ([], []))
        log = subprocess.run(['git', '-C', self.repo, 'log', '-1', '--format=%B'], capture_output=True, text=True).stdout
        self.assertEqual(log.strip(), '#12 add b\n\nbody line')  # "#" line kept
        self.assertEqual(r['head'], server.head())

    def test_amend(self):
        write(self.repo, 'a.txt', 'changed\n')
        server.post_stage({'all': True})
        server.post_commit({'message': 'second'})
        before = server.head()
        server.post_commit({'message': 'second, reworded', 'amend': True})
        self.assertNotEqual(server.head(), before)
        count = subprocess.run(['git', '-C', self.repo, 'rev-list', '--count', 'HEAD'], capture_output=True, text=True).stdout
        self.assertEqual(count.strip(), '2')

    def test_skip_hooks(self):
        hook = os.path.join(self.repo, '.git', 'hooks', 'pre-commit')
        with open(hook, 'w') as f:
            f.write('#!/bin/sh\necho "lint-staged: npx not found" >&2\nexit 1\n')
        os.chmod(hook, 0o755)
        write(self.repo, 'a.txt', 'changed\n')
        server.post_stage({'all': True})
        before = server.head()
        with self.assertRaises(server.GitError) as e:  # hooks run by default
            server.post_commit({'message': 'blocked'})
        self.assertIn('npx not found', str(e.exception))  # the dialog shows the hook's output
        self.assertEqual(server.head(), before)
        server.post_commit({'message': 'skipped hook', 'noVerify': True})
        self.assertNotEqual(server.head(), before)

    def test_commit_validation(self):
        with self.assertRaises(ValueError):
            server.post_commit({'message': '   '})
        with self.assertRaises(server.GitError):  # nothing staged
            server.post_commit({'message': 'empty'})
        with self.assertRaises(ValueError):
            server.post_stage({'paths': ['not-a-changed-file.txt']})
        with self.assertRaises(ValueError):
            server.post_stage({'paths': 'a.txt'})
        with self.assertRaises(ValueError):
            server.post_pull({'mode': 'yolo'})

    @unittest.skipIf(os.name == 'nt', 'Windows does not allow "*" in file names')
    def test_literal_pathspec(self):
        write(self.repo, '*.txt', 'star\n')  # must not stage every .txt
        write(self.repo, 'a.txt', 'changed\n')
        server.post_stage({'paths': ['*.txt']})
        self.assertEqual(self.wip(), (['a.txt'], ['*.txt']))

    def test_push_pull_fetch(self):
        write(self.repo, 'a.txt', 'two\n')
        server.post_stage({'all': True})
        server.post_commit({'message': 'second'})
        server.post_push({})
        theirs = subprocess.run(['git', '-C', self.origin, 'log', '-1', '--format=%s', 'main'], capture_output=True, text=True).stdout
        self.assertEqual(theirs.strip(), 'second')
        # someone else pushes; we fetch, then pull fast-forward
        write(self.other, 'c.txt', 'see\n')
        sh(self.other, 'add', '.')
        sh(self.other, 'commit', '-q', '-m', 'from other')
        sh(self.other, 'pull', '-q', '--rebase')
        sh(self.other, 'push', '-q')
        server.post_fetch({})
        refs = {r['name']: r for r in server.api_refs({})}
        self.assertEqual(refs['main']['behind'], 1)
        server.post_pull({'mode': 'ff'})
        self.assertTrue(os.path.exists(os.path.join(self.repo, 'c.txt')))

    def test_push_new_branch_asks_for_upstream(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        r = server.post_push({})
        self.assertEqual(r, {'needsUpstream': True, 'remote': 'origin', 'branch': 'feature'})
        server.post_push({'setUpstream': True})
        up = subprocess.run(['git', '-C', self.repo, 'rev-parse', '--abbrev-ref', '@{u}'], capture_output=True, text=True).stdout
        self.assertEqual(up.strip(), 'origin/feature')

    def test_pull_upstream_gone(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        server.post_push({'setUpstream': True})
        sh(self.other, 'push', '-q', 'origin', '--delete', 'feature')  # e.g. PR merged, branch deleted
        # 1) deleted on the remote, local tracking ref still there: git's cryptic error gets explained
        with self.assertRaises(server.GitError) as e:
            server.post_pull({'mode': 'ff'})
        self.assertIn('origin/feature no longer exists on the remote', str(e.exception))
        self.assertIn('no such ref was fetched', str(e.exception))
        # 2) after fetch --prune the tracking ref is gone too: caught before running git pull
        server.post_fetch({})
        self.assertTrue({r['name']: r for r in server.api_refs({})}['feature']['gone'])
        with self.assertRaises(server.GitError) as e:
            server.post_pull({'mode': 'ff'})
        self.assertIn('origin/feature no longer exists on the remote', str(e.exception))
        # Push publishes it again (tracking config is still there, so no upstream question)
        server.post_push({})
        server.post_fetch({})
        self.assertFalse({r['name']: r for r in server.api_refs({})}['feature']['gone'])
        server.post_pull({'mode': 'ff'})

    def test_checkout_local_and_remote(self):
        # someone else publishes a branch; we fetch it and check it out as a local tracking branch
        sh(self.other, 'checkout', '-q', '-b', 'theirs')
        write(self.other, 't.txt', 'their work\n')
        sh(self.other, 'add', '.')
        sh(self.other, 'commit', '-q', '-m', 'their work')
        sh(self.other, 'push', '-q', '-u', 'origin', 'theirs')
        server.post_fetch({})
        server.post_checkout({'remote': 'origin/theirs'})
        self.assertEqual(server.current_branch(), 'theirs')
        refs = {(r['type'], r['name']): r for r in server.api_refs({})}
        self.assertEqual(refs[('branch', 'theirs')]['upstream'], 'origin/theirs')
        self.assertTrue(os.path.exists(os.path.join(self.repo, 't.txt')))
        # back to a local branch, then "check out" the remote again: reuses the local branch
        server.post_checkout({'branch': 'main'})
        self.assertEqual(server.current_branch(), 'main')
        server.post_checkout({'remote': 'origin/theirs'})
        self.assertEqual(server.current_branch(), 'theirs')

    def test_checkout_remote_name_taken(self):
        sh(self.repo, 'branch', '-q', '--no-track', 'clash', 'main')  # local "clash" without upstream
        sh(self.other, 'push', '-q', 'origin', 'main:clash')
        server.post_fetch({})
        with self.assertRaises(server.GitError) as e:
            server.post_checkout({'remote': 'origin/clash'})
        self.assertIn('already exists', str(e.exception))
        self.assertEqual(server.current_branch(), 'main')

    def test_checkout_keeps_or_protects_changes(self):
        sh(self.repo, 'branch', '-q', 'side')
        write(self.repo, 'a.txt', 'local edit\n')
        server.post_checkout({'branch': 'side'})  # no conflict: the edit comes along
        self.assertEqual(server.current_branch(), 'side')
        with open(os.path.join(self.repo, 'a.txt')) as f:
            self.assertEqual(f.read(), 'local edit\n')
        sh(self.repo, 'stash', '-q')
        sh(self.repo, 'checkout', '-q', 'main')
        write(self.repo, 'a.txt', 'main changed\n')
        sh(self.repo, 'commit', '-qam', 'main changes a')
        write(self.repo, 'a.txt', 'conflicting edit\n')
        with self.assertRaises(server.GitError):  # would overwrite the edit: git refuses
            server.post_checkout({'branch': 'side'})
        self.assertEqual(server.current_branch(), 'main')
        with open(os.path.join(self.repo, 'a.txt')) as f:
            self.assertEqual(f.read(), 'conflicting edit\n')

    def test_checkout_bad_input(self):
        for body in ({'branch': 'nope'}, {'branch': '--orphan'}, {'branch': 3},
                     {'remote': 'origin/nope'}, {'remote': '--detach'}, {}):
            with self.assertRaises(ValueError, msg=body):
                server.post_checkout(body)

    def test_fast_forward_other_branch(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        write(self.other, 'n.txt', 'new\n')
        sh(self.other, 'add', '.')
        sh(self.other, 'commit', '-q', '-m', 'new on main')
        sh(self.other, 'push', '-q')
        theirs = subprocess.run(['git', '-C', self.other, 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
        server.post_ff({'branch': 'main'})  # main updated without leaving feature
        self.assertEqual(server.ref_hash('refs/heads/main'), theirs)
        self.assertEqual(server.current_branch(), 'feature')
        with self.assertRaises(server.GitError) as e:
            server.post_ff({'branch': 'feature'})  # checked out (and no upstream)
        self.assertIn('checked out', str(e.exception))

    def test_fast_forward_refuses_divergence(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        sh(self.repo, 'branch', '-q', '-f', 'main', 'HEAD')  # keep main at the shared commit
        sh(self.repo, 'checkout', '-q', 'main')
        write(self.repo, 'mine.txt', 'mine\n')
        sh(self.repo, 'add', '.')
        sh(self.repo, 'commit', '-q', '-m', 'local only')
        sh(self.repo, 'checkout', '-q', 'feature')
        write(self.other, 'theirs.txt', 'theirs\n')
        sh(self.other, 'add', '.')
        sh(self.other, 'commit', '-q', '-m', 'remote only')
        sh(self.other, 'push', '-q')
        before = server.ref_hash('refs/heads/main')
        with self.assertRaises(server.GitError) as e:
            server.post_ff({'branch': 'main'})
        self.assertIn('diverged', str(e.exception))
        self.assertEqual(server.ref_hash('refs/heads/main'), before)

    def commit_file(self, repo, name, text, msg):
        write(repo, name, text)
        sh(repo, 'add', '.')
        sh(repo, 'commit', '-q', '-m', msg)

    def parents(self, rev='HEAD'):
        out = subprocess.run(['git', '-C', self.repo, 'rev-list', '--parents', '-n1', rev], capture_output=True, text=True).stdout
        return out.split()[1:]

    def test_merge_fast_forward_and_no_ff(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        self.commit_file(self.repo, 'f.txt', 'f\n', 'feature work')
        tip = server.head()
        sh(self.repo, 'checkout', '-q', 'main')
        server.post_merge({'kind': 'branch', 'name': 'feature'})  # main is behind: fast-forward
        self.assertEqual(server.head(), tip)
        sh(self.repo, 'checkout', '-q', '-b', 'feature2')
        self.commit_file(self.repo, 'g.txt', 'g\n', 'more work')
        sh(self.repo, 'checkout', '-q', 'main')
        server.post_merge({'kind': 'branch', 'name': 'feature2', 'mode': 'no-ff'})
        self.assertEqual(len(self.parents()), 2)  # merge commit even though ff was possible

    def test_merge_remote_branch_creates_merge_commit(self):
        self.commit_file(self.other, 'o.txt', 'o\n', 'theirs')
        sh(self.other, 'push', '-q')
        self.commit_file(self.repo, 'm.txt', 'm\n', 'ours')
        server.post_fetch({})
        r = server.post_merge({'kind': 'remote', 'name': 'origin/main'})
        self.assertIn('Merge made', r)  # git's output (the HTTP layer wraps it as {output})
        self.assertEqual(len(self.parents()), 2)
        self.assertTrue(os.path.exists(os.path.join(self.repo, 'o.txt')))
        self.assertIsNone(server.repo_op())

    def make_conflict(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        self.commit_file(self.repo, 'a.txt', 'feature version\n', 'feature edits a')
        sh(self.repo, 'checkout', '-q', 'main')
        self.commit_file(self.repo, 'a.txt', 'main version\n', 'main edits a')
        return server.post_merge({'kind': 'branch', 'name': 'feature'})

    def test_merge_conflict_resolve_and_commit(self):
        r = self.make_conflict()
        self.assertEqual(r['conflicts'], ['a.txt'])
        self.assertEqual(server.repo_op(), 'merge')
        self.assertEqual(server.api_state({})['op'], 'merge')
        d = server.api_commit({'h': 'WIP'})
        self.assertEqual((d['op'], d['conflicts']), ('merge', ['a.txt']))
        self.assertEqual(d['opTitle'], "Merge branch 'feature'")
        self.assertNotIn('#', d['opMessage'])  # git's "# Conflicts:" block stripped
        self.assertEqual([f['st'] for f in d['unstaged']], ['U'])
        with self.assertRaises(server.GitError):  # unresolved: git refuses to commit
            server.post_commit({'message': d['opMessage']})
        with self.assertRaises(server.GitError):  # no second merge on top
            server.post_merge({'kind': 'branch', 'name': 'feature'})
        write(self.repo, 'a.txt', 'resolved\n')
        server.post_stage({'paths': ['a.txt']})
        self.assertEqual(server.api_commit({'h': 'WIP'})['conflicts'], [])
        server.post_commit({'message': d['opMessage']})
        self.assertIsNone(server.repo_op())
        self.assertEqual(len(self.parents()), 2)

    def test_conflict_read_and_sides(self):
        self.make_conflict()
        c = server.api_conflict({'path': 'a.txt'})
        self.assertEqual(c['stages'], [1, 2, 3])
        self.assertEqual(c['sides']['ours'], {'name': 'main', 'short': 'yours'})
        self.assertEqual(c['sides']['theirs'], {'name': 'feature', 'short': 'incoming'})
        self.assertIn('<<<<<<< HEAD\nmain version\n=======\nfeature version\n>>>>>>> feature', c['text'])
        self.assertFalse(c['binary'])
        self.assertEqual(server.api_commit({'h': 'WIP'})['sides'], c['sides'])
        with self.assertRaises(ValueError):  # only conflicted files
            server.api_conflict({'path': 'not-conflicted.txt'})

    def test_resolve_whole_file_with_a_side(self):
        self.make_conflict()
        server.post_resolve({'path': 'a.txt', 'side': 'theirs'})
        with open(os.path.join(self.repo, 'a.txt')) as f:
            self.assertEqual(f.read(), 'feature version\n')
        self.assertEqual(server.conflicted_paths(), [])
        self.assertEqual([f['path'] for f in server.api_commit({'h': 'WIP'})['staged']], ['a.txt'])
        with self.assertRaises(ValueError):
            server.post_resolve({'path': 'a.txt', 'side': 'ours'})  # no longer conflicted

    def test_resolve_side_that_deleted_the_file(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        sh(self.repo, 'rm', '-q', 'a.txt')
        sh(self.repo, 'commit', '-q', '-m', 'delete a')
        sh(self.repo, 'checkout', '-q', 'main')
        self.commit_file(self.repo, 'a.txt', 'main edit\n', 'edit a')
        r = server.post_merge({'kind': 'branch', 'name': 'feature'})
        self.assertEqual(r['conflicts'], ['a.txt'])  # modify/delete
        self.assertEqual(server.api_conflict({'path': 'a.txt'})['stages'], [1, 2])
        server.post_resolve({'path': 'a.txt', 'side': 'theirs'})  # feature deleted it
        self.assertFalse(os.path.exists(os.path.join(self.repo, 'a.txt')))
        self.assertEqual(server.conflicted_paths(), [])

    def test_resolve_with_edited_content(self):
        self.make_conflict()
        with self.assertRaises(ValueError):  # markers left in: refused
            server.post_resolve_content({'path': 'a.txt', 'content': '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feature\n'})
        server.post_resolve_content({'path': 'a.txt', 'content': 'main version\r\nfeature version\r\n'})
        with open(os.path.join(self.repo, 'a.txt'), 'rb') as f:
            self.assertEqual(f.read(), b'main version\r\nfeature version\r\n')  # written as given
        self.assertEqual(server.conflicted_paths(), [])
        d = server.api_commit({'h': 'WIP'})
        server.post_commit({'message': d['opMessage']})
        self.assertIsNone(server.repo_op())

    def test_resolve_refuses_paths_outside_repo(self):
        self.make_conflict()
        for path in ('../x', '/etc/passwd', 'a.txt/../../x'):
            with self.assertRaises(ValueError):
                server.post_resolve_content({'path': path, 'content': 'x'})
        with self.assertRaises(ValueError):
            server.worktree_file('../outside')

    def test_stash_push_list_pop(self):
        write(self.repo, 'a.txt', 'edited\n')
        write(self.repo, 'new.txt', 'untracked\n')
        server.post_stash({'message': 'half done'})
        self.assertEqual(server.status_files(), [])  # clean, untracked included
        s = server.api_stashes({})
        self.assertEqual(len(s), 1)
        self.assertEqual((s[0]['ref'], s[0]['index']), ('stash@{0}', 0))
        self.assertIn('half done', s[0]['msg'])
        self.assertEqual(server.api_state({})['stashes'], 1)
        server.post_stash_apply({'index': 0, 'h': s[0]['h'], 'pop': True})
        self.assertEqual(server.api_stashes({}), [])
        with open(os.path.join(self.repo, 'a.txt')) as f:
            self.assertEqual(f.read(), 'edited\n')
        self.assertTrue(os.path.exists(os.path.join(self.repo, 'new.txt')))

    def test_stash_apply_keeps_and_drop(self):
        write(self.repo, 'a.txt', 'edited\n')
        server.post_stash({})
        h = server.api_stashes({})[0]['h']
        server.post_stash_apply({'index': 0, 'h': h})
        self.assertEqual(len(server.api_stashes({})), 1)  # apply keeps it
        with self.assertRaises(server.GitError):  # stale index/hash pair refused
            server.post_stash_drop({'index': 0, 'h': '0' * 40})
        server.post_stash_drop({'index': 0, 'h': h})
        self.assertEqual(server.api_stashes({}), [])
        with self.assertRaises(server.GitError):
            server.post_stash({})  # a.txt is still edited... stash it, then nothing left
            server.post_stash({})

    def test_stash_nothing_and_conflicting_apply(self):
        with self.assertRaises(server.GitError):
            server.post_stash({})
        write(self.repo, 'a.txt', 'stashed version\n')
        server.post_stash({})
        h = server.api_stashes({})[0]['h']
        self.commit_file(self.repo, 'a.txt', 'committed version\n', 'change a')
        r = server.post_stash_apply({'index': 0, 'h': h, 'pop': True})
        self.assertEqual(r['conflicts'], ['a.txt'])
        self.assertEqual(len(server.api_stashes({})), 1)  # not dropped on conflict
        d = server.api_commit({'h': 'WIP'})
        self.assertIsNone(d['op'])
        self.assertEqual(d['sides']['theirs'], {'name': 'stash', 'short': 'stash'})
        server.post_resolve({'path': 'a.txt', 'side': 'theirs'})
        with open(os.path.join(self.repo, 'a.txt')) as f:
            self.assertEqual(f.read(), 'stashed version\n')

    def test_create_branch(self):
        root = server.head()
        self.commit_file(self.repo, 'b.txt', 'b\n', 'second')
        server.post_branch({'name': 'from-root', 'from': root})
        self.assertEqual(server.ref_hash('refs/heads/from-root'), root)
        self.assertEqual(server.current_branch(), 'main')
        server.post_branch({'name': ' topic ', 'checkout': True})  # trimmed, from HEAD
        self.assertEqual(server.current_branch(), 'topic')
        with self.assertRaises(server.GitError):
            server.post_branch({'name': 'topic'})  # exists
        for bad in ('has space', 'a..b', '-x', '', 'x~1', 'x:y'):
            with self.assertRaises(ValueError, msg=bad):
                server.post_branch({'name': bad})
        with self.assertRaises(ValueError):
            server.post_branch({'name': 'ok', 'from': 'main; rm -rf /'})

    def test_discard_files(self):
        write(self.repo, 'a.txt', 'edited\n')
        write(self.repo, 'u.txt', 'untracked\n')
        write(self.repo, 'n.txt', 'new and staged\n')
        sh(self.repo, 'add', 'n.txt')
        write(self.repo, 'keep.txt', 'not discarded\n')
        server.post_discard({'paths': ['a.txt', 'u.txt', 'n.txt']})
        with open(os.path.join(self.repo, 'a.txt')) as f:
            self.assertEqual(f.read(), 'one\n')
        self.assertFalse(os.path.exists(os.path.join(self.repo, 'u.txt')))
        self.assertFalse(os.path.exists(os.path.join(self.repo, 'n.txt')))
        self.assertEqual([s['path'] for s in server.status_files()], ['keep.txt'])
        with self.assertRaises(ValueError):
            server.post_discard({'paths': ['a.txt']})  # no longer changed
        server.post_discard({'all': True})
        self.assertEqual(server.status_files(), [])

    def test_discard_staged_rename_and_refusals(self):
        sh(self.repo, 'mv', 'a.txt', 'moved.txt')
        server.post_discard({'paths': ['moved.txt']})
        self.assertTrue(os.path.exists(os.path.join(self.repo, 'a.txt')))
        self.assertFalse(os.path.exists(os.path.join(self.repo, 'moved.txt')))
        self.assertEqual(server.status_files(), [])
        self.make_conflict()
        with self.assertRaises(server.GitError):  # during a merge: use Abort
            server.post_discard({'all': True})

    def test_last_fetch(self):
        self.assertIsNone(server.last_fetch())
        server.post_fetch({})
        self.assertIsInstance(server.api_state({})['lastFetch'], int)

    def test_repo_status_for_home(self):
        write(self.repo, 'a.txt', 'edited\n')
        self.commit_file(self.other, 'o.txt', 'o\n', 'from other')
        sh(self.other, 'push', '-q')
        s = server.repo_status(self.repo, fetch=True)
        self.assertEqual((s['ok'], s['branch'], s['upstream']), (True, 'main', 'origin/main'))
        self.assertEqual((s['ahead'], s['behind'], s['dirty'], s['conflicts'], s['op']), (0, 1, 1, 0, None))
        self.assertEqual(s['last']['subject'], 'first')
        self.assertEqual(s['remote'], self.origin)
        self.assertIsInstance(s['lastFetch'], int)
        self.assertNotIn('fetchError', s)
        missing = os.path.join(self.tmp, 'nope')
        self.assertEqual(server.repo_status(missing), {'path': missing, 'ok': False, 'error': 'Folder not found'})
        self.assertEqual(server.repo_status(self.tmp)['error'], 'Not a git repository')

    def test_start_branch_from_newest_base(self):
        # origin/main moved on (pushed from elsewhere): the new branch starts there, after a fetch
        self.commit_file(self.other, 'o.txt', 'o\n', 'from other')
        sh(self.other, 'push', '-q')
        write(self.repo, 'a.txt', 'uncommitted\n')  # comes along
        r = server.start_branch(self.repo, 'CPQ-7-Add-Thing', 'main', fetch=True)
        self.assertEqual((r['ok'], r['existed'], r['base']), (True, False, 'origin/main'))
        self.assertEqual(server.current_branch(), 'CPQ-7-Add-Thing')
        self.assertEqual(server.head(), server.ref_hash('refs/remotes/origin/main'))
        self.assertIsNone(server.upstream_of_head())  # first Push publishes it under its own name
        self.assertEqual([f['path'] for f in server.status_files()], ['a.txt'])
        # again: only switches to it
        sh(self.repo, 'switch', '-q', 'main')
        r = server.start_branch(self.repo, 'CPQ-7-Add-Thing', 'main')
        self.assertEqual((r['ok'], r['existed']), (True, True))
        self.assertEqual(server.current_branch(), 'CPQ-7-Add-Thing')

    def test_start_branch_already_pushed_tracks_it(self):
        # the issue's branch exists only on origin (pushed from elsewhere): check it out tracking it
        sh(self.other, 'switch', '-q', '-c', 'CPQ-8-Pushed')
        self.commit_file(self.other, 'p.txt', 'p\n', 'pushed work')
        sh(self.other, 'push', '-q', '-u', 'origin', 'CPQ-8-Pushed')
        r = server.start_branch(self.repo, 'CPQ-8-Pushed', 'main', fetch=True)
        self.assertEqual((r['ok'], r['existed'], r['base']), (True, 'remote', 'origin/CPQ-8-Pushed'))
        self.assertEqual(server.current_branch(), 'CPQ-8-Pushed')
        self.assertEqual(server.upstream_of_head(), 'origin/CPQ-8-Pushed')

    def test_list_branches(self):
        sh(self.repo, 'branch', 'CPQ-3-Local')
        server.post_fetch({})
        b = server.list_branches(self.repo)
        self.assertEqual((b['ok'], b['current'], b['remote_name']), (True, 'main', 'origin'))
        self.assertEqual(sorted(x['name'] for x in b['local']), ['CPQ-3-Local', 'main'])
        self.assertEqual([x['name'] for x in b['remote']], ['origin/main'])  # origin/HEAD left out
        self.assertEqual(next(x for x in b['local'] if x['name'] == 'main')['upstream'], 'origin/main')
        out = subprocess.run([sys.executable, os.path.join(os.path.dirname(server.__file__), 'server.py'),
                              '--branches', self.repo], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual(json.loads(out.stdout)['current'], 'main')

    def test_list_remotes(self):
        sh(self.repo, 'remote', 'add', 'upstream', 'https://github.com/acme/app.git')
        r = server.list_remotes(self.repo)
        self.assertEqual((r['ok'], r['default']), (True, 'origin'))
        self.assertEqual(r['remotes'], [{'name': 'origin', 'url': self.origin}, {'name': 'upstream', 'url': 'https://github.com/acme/app.git'}])
        out = subprocess.run([sys.executable, os.path.join(os.path.dirname(server.__file__), 'server.py'),
                              '--remotes', self.repo], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual(json.loads(out.stdout)['default'], 'origin')
        self.assertEqual(server.list_remotes(os.path.join(self.tmp, 'nope'))['error'], 'Folder not found')

    def test_start_branch_refusals(self):
        self.assertIn('not a valid branch name', server.start_branch(self.repo, 'bad name', 'main')['error'])
        self.assertIn('No branch "dev"', server.start_branch(self.repo, 'CPQ-1-x', 'dev')['error'])
        sh(self.repo, 'branch', 'local-only')  # a base with no remote copy: the local branch is used
        r = server.start_branch(self.repo, 'CPQ-2-y', 'local-only')
        self.assertEqual((r['ok'], r['base']), (True, 'local-only'))
        self.assertEqual(server.start_branch(os.path.join(self.tmp, 'nope'), 'x', 'main')['error'], 'Folder not found')

    def test_start_branch_cli(self):
        out = subprocess.run([sys.executable, os.path.join(os.path.dirname(server.__file__), 'server.py'),
                              '--start-branch', self.repo, 'CPQ-9-Cli', 'main'], capture_output=True, text=True,
                             stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual(json.loads(out.stdout), {'ok': True, 'branch': 'CPQ-9-Cli', 'existed': False, 'base': 'origin/main'})

    def test_status_cli_many_repos(self):
        out = subprocess.run([sys.executable, os.path.join(os.path.dirname(server.__file__), 'server.py'),
                              '--status', self.repo, self.other], capture_output=True, text=True,
                             stdin=subprocess.DEVNULL, timeout=60)
        res = json.loads(out.stdout)
        self.assertEqual([r['path'] for r in res], [self.repo, self.other])
        self.assertTrue(all(r['ok'] and r['branch'] == 'main' for r in res))

    def clone(self, url, dest, token=''):
        out = subprocess.run([sys.executable, os.path.join(os.path.dirname(server.__file__), 'server.py'),
                              '--clone', url, dest], input=token + '\n', capture_output=True, text=True, timeout=120)
        return [json.loads(l) for l in out.stdout.splitlines() if l.strip()]

    def test_clone_cli(self):
        dest = os.path.join(self.tmp, 'cloned')
        ev = self.clone(self.origin, dest)
        self.assertEqual(ev[-1], {'done': dest})
        self.assertTrue(any('progress' in e for e in ev[:-1]))  # e.g. "Cloning into ..."
        self.assertTrue(os.path.exists(os.path.join(dest, 'a.txt')))
        self.assertIn('already exists', self.clone(self.origin, dest)[-1]['error'])
        bad = os.path.join(self.tmp, 'bad')
        self.assertIn('error', self.clone(os.path.join(self.tmp, 'no-such-repo.git'), bad)[-1])
        self.assertFalse(os.path.exists(bad))  # no empty folder left behind
        self.assertIn('Not a repository URL', self.clone('--upload-pack=touch x', bad)[-1]['error'])

    def test_clone_env_token_only_for_github(self):
        env = server.clone_env('https://github.com/acme/app.git', 's3cret')
        keys = {env[f'GIT_CONFIG_KEY_{i}']: env[f'GIT_CONFIG_VALUE_{i}'] for i in range(int(env['GIT_CONFIG_COUNT']))}
        self.assertTrue(keys['http.https://github.com/.extraheader'].startswith('AUTHORIZATION: basic '))
        self.assertEqual(keys['core.autocrlf'], 'false')  # keeps config set by the caller
        self.assertEqual(env['GIT_TERMINAL_PROMPT'], '0')
        other = server.clone_env('https://gitlab.com/acme/app.git', 's3cret')
        self.assertFalse(any('extraheader' in other.get(f'GIT_CONFIG_KEY_{i}', '') for i in range(int(other['GIT_CONFIG_COUNT']))))
        self.assertNotIn('s3cret', ' '.join(server.clone_env('https://github.com/a/b', 's3cret').values()))  # only base64, in env

    def test_merge_abort(self):
        before = server.ref_hash('refs/heads/main')
        self.make_conflict()
        before = server.head()
        server.post_abort({})
        self.assertIsNone(server.repo_op())
        self.assertEqual(server.head(), before)
        with open(os.path.join(self.repo, 'a.txt')) as f:
            self.assertEqual(f.read(), 'main version\n')
        with self.assertRaises(server.GitError):
            server.post_abort({})  # nothing in progress

    def test_merge_check_preview(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        self.commit_file(self.repo, 'f1.txt', '1\n', 'one')
        self.commit_file(self.repo, 'f2.txt', '2\n', 'two')
        sh(self.repo, 'checkout', '-q', 'main')
        c = server.merge_check({'kind': 'branch', 'name': 'feature'})
        self.assertEqual((c['current'], c['incoming'], c['subjects']), ('main', 2, ['two', 'one']))
        self.assertTrue(c['fastForward'])
        self.assertEqual(c['blockers'], [])
        self.commit_file(self.repo, 'm.txt', 'm\n', 'main moved on')
        self.assertFalse(server.merge_check({'kind': 'branch', 'name': 'feature'})['fastForward'])
        server.post_merge({'kind': 'branch', 'name': 'feature'})
        c = server.merge_check({'kind': 'branch', 'name': 'feature'})
        self.assertTrue(c['upToDate'])
        self.assertIn('already contains', server.post_merge({'kind': 'branch', 'name': 'feature'}))

    def test_merge_blocked_by_uncommitted_changes(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        self.commit_file(self.repo, 'f.txt', 'f\n', 'feature')
        sh(self.repo, 'checkout', '-q', 'main')
        write(self.repo, 'scratch.txt', 'untracked is fine\n')
        self.assertEqual(server.merge_check({'kind': 'branch', 'name': 'feature'})['blockers'], [])
        write(self.repo, 'a.txt', 'edited but not committed\n')
        c = server.merge_check({'kind': 'branch', 'name': 'feature'})
        self.assertEqual(len(c['blockers']), 1)
        self.assertIn('uncommitted changes', c['blockers'][0])
        before = server.head()
        with self.assertRaises(server.GitError):  # enforced on the server too
            server.post_merge({'kind': 'branch', 'name': 'feature'})
        self.assertEqual(server.head(), before)

    def test_merge_blocked_when_behind_upstream(self):
        sh(self.repo, 'checkout', '-q', '-b', 'feature')
        self.commit_file(self.repo, 'f.txt', 'f\n', 'feature')
        sh(self.repo, 'checkout', '-q', 'main')
        self.commit_file(self.other, 'o.txt', 'o\n', 'pushed by someone else')
        sh(self.other, 'push', '-q')
        server.post_fetch({})
        c = server.merge_check({'kind': 'branch', 'name': 'feature'})
        self.assertEqual(c['behind'], 1)
        self.assertIn('behind origin/main', c['blockers'][0])
        with self.assertRaises(server.GitError):
            server.post_merge({'kind': 'branch', 'name': 'feature'})
        # merging the upstream itself is how you catch up, so that one is allowed
        self.assertEqual(server.merge_check({'kind': 'remote', 'name': 'origin/main'})['blockers'], [])
        server.post_pull({'mode': 'ff'})
        self.assertEqual(server.merge_check({'kind': 'branch', 'name': 'feature'})['blockers'], [])

    def test_merge_check_http(self):
        srv = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            url = f'http://127.0.0.1:{srv.server_port}/api/merge-check?kind=branch&name=main'
            with urllib.request.urlopen(url) as r:
                self.assertIn('is the current branch', json.loads(r.read())['blockers'][0])
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(url.replace('name=main', 'name=nope'))
            self.assertEqual(e.exception.code, 400)
        finally:
            srv.shutdown()

    def test_delete_merged_branch(self):
        sh(self.repo, 'branch', '-q', 'done')  # same commit as main: fully merged
        tip = server.ref_hash('refs/heads/done')
        r = server.post_delete_branch({'branch': 'done'})
        self.assertEqual(r['output'], f'Deleted branch done (was {tip[:7]})')
        self.assertEqual(server.ref_hash('refs/heads/done'), '')

    def test_delete_unmerged_branch_needs_force(self):
        sh(self.repo, 'checkout', '-q', '-b', 'wip')
        self.commit_file(self.repo, 'w1.txt', '1\n', 'w1')
        self.commit_file(self.repo, 'w2.txt', '2\n', 'w2')
        tip = server.head()
        sh(self.repo, 'checkout', '-q', 'main')
        r = server.post_delete_branch({'branch': 'wip'})
        self.assertEqual(r, {'needsForce': True, 'branch': 'wip', 'unique': 2, 'tip': tip})
        self.assertEqual(server.ref_hash('refs/heads/wip'), tip)  # still there
        server.post_delete_branch({'branch': 'wip', 'force': True})
        self.assertEqual(server.ref_hash('refs/heads/wip'), '')

    def test_delete_keeps_remote_copy(self):
        sh(self.repo, 'checkout', '-q', '-b', 'shared')
        self.commit_file(self.repo, 's.txt', 's\n', 'shared work')
        server.post_push({'setUpstream': True})
        sh(self.repo, 'checkout', '-q', 'main')
        r = server.post_delete_branch({'branch': 'shared'})  # pushed = merged into its upstream
        self.assertIn('Deleted branch shared', r['output'])
        self.assertTrue(server.ref_hash('refs/remotes/origin/shared'))
        theirs = subprocess.run(['git', '-C', self.origin, 'rev-parse', '--verify', '-q', 'refs/heads/shared'], capture_output=True, text=True).stdout
        self.assertTrue(theirs.strip())

    def test_delete_refuses_current_and_bad_input(self):
        with self.assertRaises(server.GitError):
            server.post_delete_branch({'branch': 'main'})
        for body in ({'branch': 'nope'}, {'branch': '-D'}, {}):
            with self.assertRaises(ValueError, msg=body):
                server.post_delete_branch(body)

    def test_merge_bad_input(self):
        for body in ({'kind': 'branch', 'name': 'nope'}, {'kind': 'tag', 'name': 'main'},
                     {'kind': 'branch', 'name': '--abort'}, {'kind': 'remote', 'name': 'origin/nope'},
                     {'kind': 'branch', 'name': 'main', 'mode': 'octopus'}, {}):
            with self.assertRaises(ValueError, msg=body):
                server.post_merge(body)
        with self.assertRaises(server.GitError):  # into itself
            server.post_merge({'kind': 'branch', 'name': 'main'})

    def test_rebase_conflict_continue_and_abort(self):
        self.commit_file(self.other, 'a.txt', 'theirs\n', 'theirs edits a')
        sh(self.other, 'push', '-q')
        self.commit_file(self.repo, 'a.txt', 'ours\n', 'ours edits a')
        with self.assertRaises(server.GitError):  # pull --rebase stops on the conflict
            server.post_pull({'mode': 'rebase'})
        self.assertEqual(server.repo_op(), 'rebase')
        d = server.api_commit({'h': 'WIP'})
        self.assertTrue(d['opTitle'].startswith('Rebasing main onto'))
        with self.assertRaises(server.GitError):  # conflicts left
            server.post_continue({})
        server.post_abort({})
        self.assertIsNone(server.repo_op())
        # again, this time resolve and continue
        with self.assertRaises(server.GitError):
            server.post_pull({'mode': 'rebase'})
        write(self.repo, 'a.txt', 'both\n')
        server.post_stage({'paths': ['a.txt']})
        server.post_continue({})
        self.assertIsNone(server.repo_op())
        self.assertEqual(server.current_branch(), 'main')
        msgs = subprocess.run(['git', '-C', self.repo, 'log', '--format=%s', '-2'], capture_output=True, text=True).stdout.split('\n')
        self.assertEqual(msgs[:2], ['ours edits a', 'theirs edits a'])

    def test_pull_without_upstream(self):
        sh(self.repo, 'checkout', '-q', '-b', 'local-only')
        with self.assertRaises(server.GitError) as e:
            server.post_pull({'mode': 'ff'})
        self.assertIn('has no upstream', str(e.exception))

    def test_pull_ff_only_refuses_divergence(self):
        write(self.other, 'c.txt', 'see\n')
        sh(self.other, 'add', '.')
        sh(self.other, 'commit', '-q', '-m', 'theirs')
        sh(self.other, 'push', '-q')
        write(self.repo, 'd.txt', 'dee\n')
        server.post_stage({'all': True})
        server.post_commit({'message': 'ours'})
        with self.assertRaises(server.GitError):
            server.post_pull({'mode': 'ff'})
        server.post_pull({'mode': 'rebase'})
        msgs = subprocess.run(['git', '-C', self.repo, 'log', '--format=%s', '-3'], capture_output=True, text=True).stdout.split('\n')
        self.assertEqual(msgs[:2], ['ours', 'theirs'])


class HttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server.REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        cls.srv = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        cls.base = f'http://127.0.0.1:{cls.srv.server_port}'
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def get(self, path, host=None):
        req = urllib.request.Request(self.base + path)
        if host:
            req.add_header('Host', host)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.headers.get('Content-Type'), r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get('Content-Type'), e.read()

    def test_static(self):
        code, ctype, body = self.get('/')
        self.assertEqual(code, 200)
        self.assertTrue(ctype.startswith('text/html'))
        self.assertIn(b'app.js', body)
        code, ctype, _ = self.get('/app.js')
        self.assertEqual((code, ctype.split(';')[0]), (200, 'text/javascript'))

    def test_pwa_files(self):
        code, ctype, body = self.get('/manifest.webmanifest')
        self.assertEqual((code, ctype.split(';')[0]), (200, 'application/manifest+json'))
        manifest = json.loads(body)
        self.assertEqual(manifest['display'], 'standalone')
        for icon in manifest['icons']:  # every icon the manifest names is served with its type
            code, ctype, data = self.get('/' + icon['src'])
            self.assertEqual((code, ctype.split(';')[0]), (200, icon['type']), icon['src'])
            if icon['type'] == 'image/png':
                self.assertEqual(ctype, 'image/png')  # no charset on binaries
                self.assertTrue(data.startswith(b'\x89PNG'))
        self.assertTrue({'192x192', '512x512'} <= {i['sizes'] for i in manifest['icons']})
        code, ctype, _ = self.get('/sw.js')
        self.assertEqual((code, ctype.split(';')[0]), (200, 'text/javascript'))
        _, _, page = self.get('/')
        self.assertIn(b'manifest.webmanifest', page)

    def test_sw_precache_list_exists(self):
        import re
        with open(os.path.join(server.WEB, 'sw.js')) as f:
            shell = re.search(r'SHELL = \[(.*?)\]', f.read()).group(1)
        for path in re.findall(r"'(/[^']*)'", shell):  # a missing file would break SW install
            self.assertEqual(self.get(path)[0], 200, path)

    def test_no_path_traversal(self):
        for p in ('/../server.py', '/%2e%2e/server.py', '/web/app.js', '/.hidden'):
            self.assertEqual(self.get(p)[0], 404, p)

    def test_host_check(self):
        self.assertEqual(self.get('/api/state', host='evil.example')[0], 403)
        self.assertEqual(self.get('/api/state', host='localhost:7777')[0], 200)

    def test_api_json(self):
        code, _, body = self.get('/api/log?limit=1')
        self.assertEqual(code, 200)
        self.assertIn('commits', json.loads(body))

    def post(self, path, body=b'{}', headers=None):
        h = {'Content-Type': 'application/json', 'X-Git-Graph': '1'}
        h.update(headers or {})
        req = urllib.request.Request(self.base + path, data=body, method='POST',
                                     headers={k: v for k, v in h.items() if v is not None})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_post_guards(self):
        tmp = tempfile.mkdtemp(prefix='evolve-graph-post-')
        saved = server.REPO
        try:
            sh(tmp, 'init', '-q')
            write(tmp, 'x.txt', 'x\n')
            server.REPO = tmp
            # what another website could send: no custom header, or a foreign Origin
            self.assertEqual(self.post('/api/stage', headers={'X-Git-Graph': None})[0], 403)
            self.assertEqual(self.post('/api/stage', headers={'Origin': 'https://evil.example'})[0], 403)
            self.assertEqual(self.post('/api/stage', headers={'Host': 'evil.example'})[0], 403)
            self.assertEqual(self.post('/api/stage', body=b'[1]')[0], 400)
            self.assertEqual(self.post('/api/nope')[0], 404)
            server.READ_ONLY = True
            self.assertEqual(self.post('/api/stage', b'{"all": true}')[0], 403)
            server.READ_ONLY = False
            code, res = self.post('/api/stage', b'{"all": true}', {'Origin': self.base})
            self.assertEqual((code, res['ok']), (200, True))
            code, res = self.post('/api/commit', b'{"message": ""}')
            self.assertEqual(code, 400)
        finally:
            server.REPO, server.READ_ONLY = saved, False
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    unittest.main()
