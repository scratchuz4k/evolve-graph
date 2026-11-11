// The diff view's syntax colours and changed-word marks (web/diffview.js). Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { langOf, tokenize, freshState, wordDiff, diffHtml } from '../web/diffview.js';

const show = (line, lang, st = freshState()) => tokenize(line, lang, st).map(t => (t.c ? `[${t.c.slice(2)}:${t.t}]` : t.t)).join('');

test('langOf: by extension and by name', () => {
  assert.deepEqual(['a/b.ts', 'X.PHP', 'v.blade.php', 'Dockerfile', 'a.yml', 'x.unknown', ''].map(langOf), ['c', 'php', 'html', 'sh', 'yaml', 'plain', 'plain']);
});

test('PHP: variables, -> calls and properties, strings, numbers, comments, brackets by depth', () => {
  assert.equal(show("$a->create(['n' => $b->name, 'x' => 12]); // hi", 'php'),
    "[va:$a][op:->][fn:create][b0:(][b1:[][st:'n'] [op:=>] [va:$b][op:->][pr:name], [st:'x'] [op:=>] [nu:12][b1:]][b0:)]; [cm:// hi]");
});

test('block comments and bracket depth continue on the next line', () => {
  const st = freshState();
  assert.equal(show('if (x) { /* start', 'c', st), '[kw:if] [b0:(]x[b0:)] [b0:{] [cm:/* start]');
  assert.equal(show('still */ f(1)', 'c', st), '[cm:still */] [fn:f][b1:(][nu:1][b1:)]');
  assert.equal(show('}', 'c', st), '[b0:}]');
});

test('JSON keys, YAML keys, CSS properties, HTML tags', () => {
  assert.equal(show('"a": "b", "n": 1', 'json'), '[pr:"a"][op::] [st:"b"], [pr:"n"][op::] [nu:1]');
  assert.equal(show('name: x # c', 'yaml'), '[pr:name][op::] x [cm:# c]');
  assert.equal(show('.a { color: var(--fg) }', 'css'), '[ty:.a] [b0:{] [pr:color][op::] [fn:var][b1:(]--fg[b1:)] [b0:}]');
  assert.equal(show('<a href="x">{{ t }}</a>', 'html'), '[tg:<a] [at:href]=[st:"x"][tg:>][b0:{][b1:{] t [b1:}][b0:}][tg:</a][tg:>]');
});

test('wordDiff marks the words that changed; unrelated lines get no marks', () => {
  assert.deepEqual(wordDiff('const b = 2;', 'const b = 3;'), { a: [[10, 11]], b: [[10, 11]] });
  assert.deepEqual(wordDiff('foo(a, b)', 'foo(a, c, b)'), { a: [], b: [[7, 10]] }); // "c, " added
  assert.equal(wordDiff('return items.map(x => x.id);', 'throw new Error("nope")'), null);
  assert.equal(wordDiff('same', 'same'), null);
});

test('diffHtml pairs a removed line with its added version and colours both', () => {
  const h = diffHtml('@@ -1,2 +1,2 @@\n x(\n-const b = 2;\n+const b = 3;\n', 'a.js');
  assert.match(h, /<tr class="dl"><td class="ln">2<\/td><td class="ln"><\/td><td><span class="sg">-<\/span><span class="h-kw">const<\/span> b <span class="h-op">=<\/span> <span class="cw"><span class="h-nu">2<\/span><\/span>;/);
  assert.match(h, /<span class="cw"><span class="h-nu">3<\/span><\/span>/);
  // one mark over several tokens; a gap row between hunks
  assert.match(diffHtml('@@ -1 +1 @@\n-f(a);\n+f(b, 12);\n@@ -9 +9 @@\n x\n', 'a.js'), /<span class="cw">b, <span class="h-nu">12<\/span><\/span>.*<tr class="gap">/);
  assert.match(diffHtml('@@ -1 +1 @@\n-<b>\n+<i>\n', 'x.txt'), /&lt;<span class="cw">b<\/span>&gt;/); // plain text is still escaped
  assert.equal(diffHtml('', 'a.js'), '<div class="empty">No textual changes</div>');
});
