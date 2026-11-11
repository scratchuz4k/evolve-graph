/**
 * Lane layout for the commit graph.
 *
 * Input: commits in display order (children before parents), each {h, p: [parentHashes], wip?}.
 * Output: {rows, max}
 *   rows[i] = {k, c, segs}
 *     k     lane (column) of commit i's node
 *     c     color id of that node
 *     segs  line segments from row i to row i+1: {a, b, c, d}
 *           a = lane at row i, b = lane at row i+1, c = color id, d = dashed
 *   max   widest lane count seen
 *
 * Each lane holds the hash it expects next. Several lanes may wait for the same commit
 * (a fork point); they converge into that commit's node on the row above it.
 */
export function layout(cs) {
  const lanes = [], colors = [], rows = [];
  let next = 0, max = 1;
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i], K = [];
    lanes.forEach((h, j) => { if (h === c.h) K.push(j); });
    let k;
    if (K.length) {
      k = K[0];
      // other lanes waiting for this commit bend into its node on the previous row
      if (K.length > 1 && i > 0) for (const g of rows[i - 1].segs) if (K.includes(g.b)) g.b = k;
    } else {
      // branch tip nobody expected: take the first free lane with a new color
      k = lanes.indexOf(null);
      if (k < 0) { k = lanes.length; lanes.push(null); }
      lanes[k] = c.h;
      colors[k] = next++;
    }
    const nc = colors[k], prev = lanes.slice(), segs = [], d = !!c.wip;
    for (const j of K) lanes[j] = null;
    lanes[k] = null;
    c.p.forEach((p, n) => {
      let j;
      if (n === 0) {
        // first parent continues this commit's lane and color
        j = k; lanes[k] = p; colors[k] = nc;
      } else {
        // merge parent: join its existing lane, or open a new one
        j = lanes.indexOf(p);
        if (j < 0) {
          j = lanes.indexOf(null);
          if (j < 0) { j = lanes.length; lanes.push(null); }
          lanes[j] = p;
          colors[j] = next++;
        }
      }
      segs.push({ a: k, b: j, c: n === 0 ? nc : colors[j], d });
    });
    // lanes passing straight through this row
    for (let j = 0; j < lanes.length; j++) {
      if (lanes[j] !== null && j !== k && prev[j] === lanes[j]) segs.push({ a: j, b: j, c: colors[j] });
    }
    while (lanes.length && lanes[lanes.length - 1] === null) { lanes.pop(); colors.pop(); }
    max = Math.max(max, prev.length, lanes.length);
    rows.push({ k, c: nc, segs });
  }
  return { rows, max };
}
