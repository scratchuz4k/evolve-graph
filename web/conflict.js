/**
 * Conflict-marker parsing for the conflict editor (pure functions, unit tested).
 *
 * git writes conflicts into the file like this (the ||||||| base part only with diff3/zdiff3):
 *
 *   <<<<<<< HEAD
 *   our lines
 *   ||||||| base
 *   original lines
 *   =======
 *   their lines
 *   >>>>>>> feature
 */

const START = /^<{7}(?: |$)/, BASE = /^\|{7}(?: |$)/, MID = /^={7}$/, END = /^>{7}(?: |$)/;

/**
 * Split a file into segments: {type: 'text', lines} and
 * {type: 'conflict', ours, base, theirs, oursLabel, theirsLabel}.
 * Returns {ok, eol, segs, conflicts}; ok is false when the markers are unbalanced or nested.
 * Line endings are remembered (eol) so the saved file keeps them.
 */
export function parseConflicts(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const segs = [];
  let cur = [], block = null, part = null, conflicts = 0;
  const flush = () => { if (cur.length) segs.push({ type: 'text', lines: cur }); cur = []; };
  for (const l of lines) {
    if (!block) {
      if (START.test(l)) {
        flush();
        block = { type: 'conflict', ours: [], base: null, theirs: [], oursLabel: l.slice(8).trim(), theirsLabel: '' };
        part = 'ours';
      } else cur.push(l);
      continue;
    }
    if (START.test(l)) return { ok: false, eol, segs: [], conflicts: 0 }; // nested: give up
    if (part === 'ours' && BASE.test(l)) { block.base = []; part = 'base'; continue; }
    if (part !== 'theirs' && MID.test(l)) { part = 'theirs'; continue; }
    if (part === 'theirs' && END.test(l)) {
      block.theirsLabel = l.slice(8).trim();
      segs.push(block);
      conflicts++;
      block = null;
      continue;
    }
    block[part].push(l);
  }
  if (block) return { ok: false, eol, segs: [], conflicts: 0 }; // never closed
  flush();
  return { ok: true, eol, segs, conflicts };
}

/** Lines for one block: 'ours', 'theirs' or 'both' (ours first). */
export function choose(block, how) {
  if (how === 'ours') return block.ours.slice();
  if (how === 'theirs') return block.theirs.slice();
  return [...block.ours, ...block.theirs];
}

/** The resolved file, or null while any block (results[k] for the k-th conflict) is unresolved. */
export function buildResult(parsed, results) {
  const out = [];
  let k = 0;
  for (const s of parsed.segs) {
    if (s.type === 'text') { out.push(...s.lines); continue; }
    const r = results[k++];
    if (r == null) return null;
    out.push(...r);
  }
  return out.join(parsed.eol);
}
