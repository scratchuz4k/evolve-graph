// Which commits the CI module asks GitHub about: the newest rows and the local branch tips at
// once; a remote branch's tip only when its panel opens (with "Loading…" until the answer).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const asked = [], hots = [];
let release;
globalThis.document = { hidden: false, querySelectorAll: () => [], querySelector: () => null };
globalThis.window = {
  gitGraphCi: {
    status: (shas, hot) => { asked.push(shas); hots.push(hot); return new Promise(r => { release = () => r({ ok: true, repo: 'a/b', results: Object.fromEntries(shas.map(h => [h, { state: 'success', counts: { success: 1 }, checks: [] }])) }); }); },
  },
};
const ci = await import('../web/ci.js');
const wait = ms => new Promise(r => setTimeout(r, ms));

test('local tips and recent rows at once, remote tips only from ciPanel', async () => {
  const refs = [
    { type: 'branch', name: 'feat', target: 'L1' },
    { type: 'remote', name: 'origin/old', target: 'R1' },
    { type: 'remote', name: 'origin/feat', target: 'L1' }, // same commit as a local tip: asked anyway
  ];
  ci.ciWatch(refs, [{ h: 'C1' }, { h: 'C2' }, { wip: true, h: 'WIP' }]);
  await wait(700); // ciWatch waits 600 ms for a burst of reloads
  assert.deepEqual(asked[0].sort(), ['C1', 'C2', 'L1']);
  release(); await wait(10);

  ci.ciPanel('R1'); // the remote branch's panel opens
  await wait(10);
  assert.deepEqual(asked[1], ['R1']);
  release(); await wait(10);

  ci.ciPanel('R1'); // known now: not asked again
  ci.ciPanel('L1');
  await wait(10);
  assert.equal(asked.length, 2);
});

test('a remote branch that moved (a push) marks its tip hot: "no checks yet" is asked again sooner', async () => {
  const refs = tip => [{ type: 'branch', name: 'feat', target: tip }, { type: 'remote', name: 'origin/feat', target: tip }];
  ci.ciWatch(refs('L1'), [{ h: 'L1', t: 0 }]); // as before: old commit, nothing moved
  await wait(700);
  assert.equal(asked.length, 2, 'L1 is known');
  ci.ciWatch(refs('L2'), [{ h: 'L2', t: 0 }, { h: 'L1', t: 0 }]); // pushed: origin/feat moved to L2
  await wait(700);
  assert.deepEqual(asked.at(-1), ['L2']);
  assert.deepEqual(hots.at(-1), ['L2']);
  release(); await wait(10);
});
