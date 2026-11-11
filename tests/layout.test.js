// Graph layout tests. Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout } from '../web/layout.js';

const c = (h, ...p) => ({ h, p });

// every segment that leaves row i must arrive at row i+1's node or at a segment starting there
function assertConnected(rows) {
  for (let i = 0; i < rows.length - 1; i++) {
    const starts = new Set(rows[i + 1].segs.map(g => g.a)).add(rows[i + 1].k);
    for (const g of rows[i].segs) assert.ok(starts.has(g.b), `row ${i}: lane ${g.b} dangles`);
  }
}

test('linear history stays in one lane', () => {
  const { rows, max } = layout([c('c', 'b'), c('b', 'a'), c('a')]);
  assert.equal(max, 1);
  assert.deepEqual(rows.map(r => r.k), [0, 0, 0]);
  assert.deepEqual(rows[2].segs, []); // root has no outgoing lines
});

test('merge opens a lane for the second parent and closes it at that commit', () => {
  //  m      merge of f into b
  //  |\
  //  b f
  //  |/
  //  a
  const cs = [c('m', 'b', 'f'), c('b', 'a'), c('f', 'a'), c('a')];
  const { rows, max } = layout(cs);
  assert.equal(max, 2);
  assert.deepEqual(rows.map(r => r.k), [0, 0, 1, 0]);
  assert.deepEqual(rows[0].segs.map(g => [g.a, g.b]), [[0, 0], [0, 1]]);
  // f's lane bends into a's node on the row above a
  assert.deepEqual(rows[2].segs.map(g => [g.a, g.b]).sort(), [[0, 0], [1, 0]]);
  assertConnected(rows);
});

test('fork: two tips waiting on the same parent converge into it', () => {
  const cs = [c('x', 'a'), c('y', 'a'), c('a')];
  const { rows } = layout(cs);
  assert.deepEqual(rows.map(r => r.k), [0, 1, 0]);
  assertConnected(rows);
  assert.ok(rows[1].segs.some(g => g.a === 1 && g.b === 0));
});

test('first parent keeps the node color, merge parent gets a new one', () => {
  const { rows } = layout([c('m', 'b', 'f'), c('b', 'a'), c('f', 'a'), c('a')]);
  const [first, second] = rows[0].segs;
  assert.equal(first.c, rows[0].c);
  assert.notEqual(second.c, rows[0].c);
  assert.equal(rows[2].c, second.c); // f is drawn in the lane color of its branch
});

test('WIP row draws dashed lines to HEAD', () => {
  const { rows } = layout([{ h: 'WIP', p: ['b'], wip: true }, c('b', 'a'), c('a')]);
  assert.equal(rows[0].segs[0].d, true);
  assert.ok(!rows[1].segs[0].d);
});

test('freed lanes are reused, trailing empty lanes are dropped', () => {
  const cs = [c('m', 'b', 'f'), c('f', 'a'), c('b', 'a'), c('t', 'a'), c('a')];
  const { rows, max } = layout(cs);
  assertConnected(rows);
  assert.ok(max <= 3);
});

test('parents outside the loaded page keep their lane open to the bottom', () => {
  const { rows } = layout([c('b', 'a')]);
  assert.deepEqual(rows[0].segs.map(g => [g.a, g.b]), [[0, 0]]);
});
