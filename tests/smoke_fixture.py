"""Throwaway repositories for the desktop smoke run (never point it at real work).

    python3 tests/smoke_fixture.py DIR

Makes DIR/origin.git (bare) and DIR/work (a clone) with:
  - main and dev, a merge commit on dev, files in folders (drawer + tree view);
  - CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items pushed to origin only
    (Start work finds it as an existing branch);
  - CPQ-532-local-only, a local branch;
  - one uncommitted change (the WIP row).
DIR is wiped first. Prints DIR/work.
"""
import os
import shutil
import subprocess
import sys


def git(cwd, *args):
    subprocess.run(['git', '-C', cwd, *args], check=True, capture_output=True, stdin=subprocess.DEVNULL)


def write(root, name, text):
    p = os.path.join(root, name)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', newline='') as f:
        f.write(text)


def commit(root, msg, files):
    for name, text in files.items():
        write(root, name, text)
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', msg)


def main(base):
    shutil.rmtree(base, ignore_errors=True)
    os.makedirs(base)
    origin, work = os.path.join(base, 'origin.git'), os.path.join(base, 'work')
    git(base, 'init', '-q', '--bare', '-b', 'main', origin)
    git(base, 'clone', '-q', origin, work)
    for k, v in (('user.name', 'Smoke Test'), ('user.email', 'smoke@example.com'), ('commit.gpgsign', 'false'), ('core.autocrlf', 'false')):
        git(work, 'config', k, v)
    git(work, 'checkout', '-q', '-B', 'main')
    commit(work, 'Initial commit', {'README.md': '# smoke\n', 'app/Models/Quote.php': '<?php\n', 'app/Services/QuoteService.php': '<?php\n'})
    git(work, 'push', '-q', '-u', 'origin', 'main')
    git(work, 'switch', '-q', '-c', 'dev')
    commit(work, 'Add quote items', {'app/Models/QuoteItem.php': '<?php\n', 'resources/js/Quote.vue': '<template/>\n'})
    git(work, 'switch', '-q', '-c', 'feature-x')
    commit(work, 'Feature X', {'resources/js/Components/Summary.vue': '<template/>\n', 'app/Models/Quote.php': '<?php // x\n'})
    git(work, 'switch', '-q', 'dev')
    commit(work, 'Fix on dev', {'README.md': '# smoke\n\ndev\n'})
    git(work, 'merge', '-q', '--no-ff', '-m', "Merge branch 'feature-x' into dev", 'feature-x')
    git(work, 'push', '-q', '-u', 'origin', 'dev')
    # an issue branch someone else pushed: only on origin
    git(work, 'switch', '-q', '-c', 'CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items')
    commit(work, 'CPQ-571: show cost and sell price', {'app/Services/QuoteService.php': '<?php // prices\n'})
    git(work, 'push', '-q', 'origin', 'CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items')
    git(work, 'switch', '-q', 'dev')
    git(work, 'branch', '-q', '-D', 'CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items')
    git(work, 'branch', '-q', 'CPQ-532-local-only')
    git(work, 'branch', '-q', '-D', 'feature-x')
    git(work, 'fetch', '-q', '--prune')
    write(work, 'README.md', '# smoke\n\ndev\nuncommitted\n')
    print(work)


if __name__ == '__main__':
    main(os.path.abspath(sys.argv[1]))
