// Which commits the CI module asks GitHub about: the newest rows and the local branch tips at
// once; a remote branch's tip only when its panel opens (with "Loading…" until the answer).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const asked = [];
let release;
globalThis.document = { hidden: false, querySelectorAll: () => [], querySelector: () => null };
globalThis.window = {
  gitGraphCi: {
    status: shas => { asked.push(shas); return new Promise(r => { release = () => r({ ok: true, repo: 'a/b', results: Object.fromEntries(shas.map(h => [h, { state: 'success', counts: { success: 1 }, checks: [] }])) }); }); },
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
