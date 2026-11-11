// The Markdown preview of the pull request description (web/markdown.js). Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdown } from '../web/markdown.js';

test('links, emphasis, code and line breaks', () => {
  assert.equal(markdown('Jira: [CPQ-532](https://x.atlassian.net/browse/CPQ-532)'),
    '<p>Jira: <a href="https://x.atlassian.net/browse/CPQ-532" target="_blank" rel="noopener">CPQ-532</a></p>');
  assert.equal(markdown('**b** *i* _j_ ~~d~~ `a*b*`\nnext'),
    '<p><strong>b</strong> <em>i</em> <em>j</em> <del>d</del> <code>a*b*</code><br>next</p>');
  assert.equal(markdown('snake_case_name'), '<p>snake_case_name</p>');
});

test('headings, quotes, rules, fenced code', () => {
  assert.equal(markdown('## Why\n\n> quoted\n\n---\n\n```js\na < b\n```'),
    '<h2>Why</h2><blockquote><p>quoted</p></blockquote><hr><pre><code class="lang-js">a &lt; b</code></pre>');
});

test('lists: nested, ordered, tasks', () => {
  assert.equal(markdown('- a\n  - b\n- [x] done\n- [ ] todo'),
    '<ul><li>a<ul><li>b</li></ul></li><li class="task"><input type="checkbox" disabled checked> done</li><li class="task"><input type="checkbox" disabled> todo</li></ul>');
  assert.equal(markdown('3. three\n4. four'), '<ol start="3"><li>three</li><li>four</li></ol>');
});

test('tables', () => {
  assert.equal(markdown('| a | b |\n|---|--:|\n| 1 | 2 |'),
    '<table><thead><tr><th>a</th><th style="text-align:right">b</th></tr></thead><tbody><tr><td>1</td><td style="text-align:right">2</td></tr></tbody></table>');
});

test('HTML comments are hidden (as on GitHub), except in code', () => {
  assert.equal(markdown('## Summary\n\n<!-- what and why\nmore -->\n\nText <!-- hint --> here'), '<h2>Summary</h2><p>Text  here</p>');
  assert.equal(markdown('```\n<!-- kept -->\n```\n<!-- gone -->'), '<pre><code>&lt;!-- kept --&gt;</code></pre>');
});

test('HTML is escaped and unsafe links are left as text', () => {
  const h = markdown('<img src=x onerror=alert(1)> [x](javascript:alert(1))');
  assert.ok(!h.includes('<img') && !h.includes('href="javascript'));
  assert.ok(h.includes('&lt;img'));
});
