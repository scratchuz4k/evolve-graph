// Conflict-marker parsing tests. Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConflicts, choose, buildResult } from '../web/conflict.js';

const FILE = [
  'line 1',
  '<<<<<<< HEAD',
  'ours a',
  'ours b',
  '=======',
  'theirs a',
  '>>>>>>> feature',
  'middle',
  '<<<<<<< HEAD',
  'ours 2',
  '||||||| base',
  'base 2',
  '=======',
  'theirs 2',
  '>>>>>>> feature',
  'last',
  '',
].join('\n');

test('splits text and conflict blocks, with labels and diff3 base', () => {
  const p = parseConflicts(FILE);
  assert.equal(p.ok, true);
  assert.equal(p.conflicts, 2);
  assert.deepEqual(p.segs.map(s => s.type), ['text', 'conflict', 'text', 'conflict', 'text']);
  const [, c1, , c2] = p.segs;
  assert.deepEqual([c1.ours, c1.theirs, c1.base], [['ours a', 'ours b'], ['theirs a'], null]);
  assert.deepEqual([c1.oursLabel, c1.theirsLabel], ['HEAD', 'feature']);
  assert.deepEqual([c2.ours, c2.base, c2.theirs], [['ours 2'], ['base 2'], ['theirs 2']]);
});

test('builds the result once every block is chosen, keeping the final newline', () => {
  const p = parseConflicts(FILE);
  assert.equal(buildResult(p, [choose(p.segs[1], 'ours')]), null); // second block still open
  const out = buildResult(p, [choose(p.segs[1], 'both'), choose(p.segs[3], 'theirs')]);
  assert.equal(out, 'line 1\nours a\nours b\ntheirs a\nmiddle\ntheirs 2\nlast\n');
});

test('hand-edited and empty results', () => {
  const p = parseConflicts(FILE);
  assert.equal(buildResult(p, [['custom'], []]), 'line 1\ncustom\nmiddle\nlast\n');
});

test('keeps Windows line endings', () => {
  const p = parseConflicts(FILE.replace(/\n/g, '\r\n'));
  assert.equal(p.eol, '\r\n');
  const out = buildResult(p, [choose(p.segs[1], 'ours'), choose(p.segs[3], 'ours')]);
  assert.equal(out, 'line 1\r\nours a\r\nours b\r\nmiddle\r\nours 2\r\nlast\r\n');
});

test('a file without markers is one text segment and round-trips', () => {
  const p = parseConflicts('a\nb\n');
  assert.deepEqual([p.ok, p.conflicts], [true, 0]);
  assert.equal(buildResult(p, []), 'a\nb\n');
});

test('unbalanced or nested markers are rejected (editor falls back to manual editing)', () => {
  assert.equal(parseConflicts('<<<<<<< HEAD\nx\n=======\ny\n').ok, false);
  assert.equal(parseConflicts('<<<<<<< HEAD\n<<<<<<< HEAD\n').ok, false);
});

test('marker-looking lines outside a block, or with 8 characters, are plain text', () => {
  const p = parseConflicts('=======\n<<<<<<<< not a marker\nok\n');
  assert.deepEqual([p.ok, p.conflicts], [true, 0]);
});
