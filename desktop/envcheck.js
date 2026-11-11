'use strict';
/*
 * Setup checks: the tools evolve-graph runs (git, Python, WSL) and whether this computer has them.
 * Main process only. probe() runs the commands; buildChecks() turns their output into the list
 * Home shows, so it can be tested without running anything.
 *
 * What's required depends on Home: Python on Windows for repositories on a Windows drive (or when
 * no repository is in WSL), git + python3 inside each WSL distro that holds a repository.
 */
const { execFile } = require('node:child_process');

const MIN_PY = [3, 8];
const PY_URL = 'https://www.python.org/downloads/';
const GIT_URL = 'https://git-scm.com/download/win';
const WSL_URL = 'https://learn.microsoft.com/windows/wsl/install';

const decode = b => { const s = Buffer.from(b || '').toString('utf8'); return s.includes('\u0000') ? Buffer.from(b).toString('utf16le') : s; };
const clean = s => s.replace(/\u0000/g, '').replace(/\r/g, '').trim();

/** Run a command once: {ok, code, out, missing} (missing: the program itself wasn't found). */
function run(cmd, args, { timeout = 20000, execFileImpl = execFile } = {}) {
  return new Promise(resolve => {
    try {
      execFileImpl(cmd, args, { windowsHide: true, timeout, encoding: 'buffer' }, (e, so, se) => {
        const out = clean(decode(so) + '\n' + decode(se));
        resolve({ ok: !e, code: e ? (typeof e.code === 'number' ? e.code : null) : 0, out, missing: !!(e && e.code === 'ENOENT') });
      });
    } catch (e) { resolve({ ok: false, code: null, out: e.message, missing: true }); }
  });
}

/** "Python 3.12.3" -> [3, 12, 3], or null. */
function parsePython(text) {
  const m = /Python (\d+)\.(\d+)(?:\.(\d+))?/.exec(text || '');
  return m ? [+m[1], +m[2], +(m[3] || 0)] : null;
}
/** "git version 2.47.1.windows.1" -> "2.47.1", or null. */
function parseGit(text) {
  const m = /git version (\d+\.\d+(?:\.\d+)?)/.exec(text || '');
  return m ? m[1] : null;
}
/** Git Credential Manager prints just its version ("2.6.1+..."). */
function parseGcm(r) {
  if (!r || !r.ok) return null;
  const m = /^(\d+\.\d+(?:\.\d+)?)/.exec(r.out);
  return m ? m[1] : null;
}
const atLeast = (v, min) => v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);
/** Windows' "python" App Execution Alias that only opens the Microsoft Store. */
const isStoreStub = r => !!r && (r.code === 9009 || /Microsoft Store|App execution aliases/i.test(r.out));

/** `wsl.exe -l -q` output -> distro names ([] when WSL has none or isn't installed). */
function parseDistros(r) {
  if (!r || !r.ok) return [];
  return r.out.split('\n').map(s => s.trim()).filter(s => /^[\w.-]+$/.test(s));
}

/** Which sides Home needs: {windows, distros}. `sides` are locate() results of Home's repositories. */
function needs(sides) {
  const distros = [];
  for (const s of sides) {
    if (s.side === 'wsl' && !distros.some(d => d.toLowerCase() === s.distro.toLowerCase())) distros.push(s.distro);
  }
  const windows = sides.some(s => s.side === 'windows' || s.side === 'native') || !distros.length;
  return { windows, distros };
}

/** Run every command the checks need. */
async function probe({ platform = process.platform, python, distros = [], runImpl = run } = {}) {
  const win = platform === 'win32';
  const [git, py, gcm, wslList] = await Promise.all([
    runImpl('git', ['--version']),
    runImpl(python || (win ? 'python' : 'python3'), ['--version']),
    win ? runImpl('git', ['credential-manager', '--version']) : null,
    win ? runImpl('wsl.exe', ['-l', '-q']) : null,
  ]);
  const wsl = {};
  const have = parseDistros(wslList).map(d => d.toLowerCase());
  await Promise.all(distros.filter(d => have.includes(d.toLowerCase())).map(async d => {
    const [g, p] = await Promise.all([
      runImpl('wsl.exe', ['-d', d, '--', 'git', '--version'], { timeout: 60000 }),
      runImpl('wsl.exe', ['-d', d, '--', 'python3', '--version'], { timeout: 60000 }),
    ]);
    wsl[d] = { git: g, python: p };
  }));
  return { platform, python: python || (win ? 'python' : 'python3'), git, py, gcm, wslList, wsl };
}

/**
 * The list Home shows: [{id, title, ok, required, detail, fix, link}]. `required` checks that
 * aren't ok are the ones counted in the bottom bar.
 */
function buildChecks(p, need) {
  const win = p.platform === 'win32';
  const out = [];
  const gitV = parseGit(p.git && p.git.out);
  out.push({
    id: 'git', title: win ? 'Git for Windows' : 'git', required: true, ok: !!gitV,
    detail: gitV ? `git ${gitV}` : 'git was not found on PATH.',
    fix: gitV ? '' : (win ? 'Install Git for Windows (keep the default options), then Re-check.' : 'Install git with your package manager, then Re-check.'),
    link: gitV || !win ? null : GIT_URL,
  });

  const pyV = parsePython(p.py && p.py.out);
  const pyOk = !!pyV && atLeast(pyV, MIN_PY);
  let pyDetail, pyFix = '';
  if (pyOk) pyDetail = `Python ${pyV.join('.')}` + (p.python !== 'python' && p.python !== 'python3' ? ` (${p.python})` : '');
  else if (pyV) { pyDetail = `Python ${pyV.join('.')} is too old: evolve-graph needs ${MIN_PY.join('.')} or newer.`; pyFix = 'Install a newer Python 3, then Re-check.'; }
  else if (win && isStoreStub(p.py)) { pyDetail = '"python" only opens the Microsoft Store: Python itself isn\'t installed.'; pyFix = 'Install Python 3 and tick "Add python.exe to PATH", then Re-check. Or set GG_PYTHON to python.exe\'s full path.'; }
  else { pyDetail = `"${p.python}" was not found.`; pyFix = win ? 'Install Python 3 and tick "Add python.exe to PATH", then Re-check. Or set GG_PYTHON to python.exe\'s full path.' : 'Install python3, then Re-check.'; }
  out.push({
    id: 'python', title: win ? 'Python 3 on Windows' : 'Python 3', required: need.windows || !win, ok: pyOk,
    detail: pyDetail + (!pyOk && win && !need.windows ? ' Only needed for repositories on a Windows drive.' : ''),
    fix: pyFix, link: pyOk || !win ? null : PY_URL,
  });

  if (!win) return out;

  const gcmV = parseGcm(p.gcm);
  out.push({
    id: 'gcm', title: 'Git Credential Manager', required: false, ok: !!gcmV,
    detail: gcmV ? `Git Credential Manager ${gcmV}` : 'Not found. Optional: used by "Use git\'s GitHub login" and to push from WSL with your Windows login.',
    fix: gcmV ? '' : 'It comes with Git for Windows (on by default in its installer).',
    link: gcmV ? null : GIT_URL,
  });

  const have = parseDistros(p.wslList);
  if (!need.distros.length) {
    out.push({
      id: 'wsl', title: 'WSL', required: false, ok: have.length > 0,
      detail: have.length ? `Distros: ${have.join(', ')}. No repository on Home is in WSL.` : 'Not installed. Only needed for repositories inside WSL.',
      fix: '', link: have.length ? null : WSL_URL,
    });
    return out;
  }
  for (const d of need.distros) {
    const id = 'wsl:' + d.toLowerCase(), title = `WSL · ${d}`;
    if (!have.some(h => h.toLowerCase() === d.toLowerCase())) {
      out.push({
        id, title, required: true, ok: false,
        detail: have.length ? `The distro "${d}" isn't installed (installed: ${have.join(', ')}).` : 'WSL isn\'t installed (or has no distros).',
        fix: have.length ? `Install ${d}, or remove its repositories from Home.` : `Install WSL and ${d}: wsl --install -d ${d}`,
        link: WSL_URL,
      });
      continue;
    }
    const r = p.wsl[d] || {};
    const g = parseGit(r.git && r.git.out), v = parsePython(r.python && r.python.out);
    const vOk = !!v && atLeast(v, MIN_PY);
    const miss = [!g && 'git', !vOk && (v ? `python3 ${MIN_PY.join('.')}+ (has ${v.join('.')})` : 'python3')].filter(Boolean);
    out.push({
      id, title, required: true, ok: !miss.length,
      detail: miss.length ? `Missing inside ${d}: ${miss.join(', ')}.` : `git ${g} · Python ${v.join('.')}`,
      fix: miss.length ? `In a ${d} terminal: sudo apt install git python3 (or your distro's package manager), then Re-check.` : '',
      link: null,
    });
  }
  return out;
}

/** Problems counted in the bottom bar, and a key that changes when they do. */
function summarize(checks) {
  const bad = checks.filter(c => c.required && !c.ok);
  return { count: bad.length, key: bad.map(c => c.id).sort().join(',') };
}

module.exports = { run, parsePython, parseGit, parseGcm, parseDistros, isStoreStub, needs, probe, buildChecks, summarize, MIN_PY };
