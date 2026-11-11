// Start screen: "opening…" spinner, or welcome with Open button, recent repos and last error.
const q = new URLSearchParams(location.search);
const $ = id => document.getElementById(id);
const name = p => p.split(/[\\/]/).filter(Boolean).pop() || p;

if (q.get('loading')) {
  $('loading').hidden = false;
  $('lpath').textContent = q.get('loading');
} else {
  $('welcome').hidden = false;
  if (q.get('error')) {
    $('error').hidden = false;
    $('error').textContent = (q.get('repo') ? q.get('repo') + '\n\n' : '') + q.get('error');
    if (window.gitGraph.home) { // a repo that failed to open: the way out is Home
      $('back').hidden = false;
      $('back').addEventListener('click', () => window.gitGraph.home());
      $('open').classList.remove('primary');
    }
  }
  $('open').addEventListener('click', () => window.gitGraph.openRepo());
  window.gitGraph.recent().then(list => {
    if (!list.length) return;
    $('recent').hidden = false;
    for (const p of list) {
      const b = document.createElement('button');
      const n = document.createElement('span'), s = document.createElement('span');
      n.className = 'name'; n.textContent = name(p);
      s.className = 'path'; s.textContent = p;
      b.append(n, s);
      b.addEventListener('click', () => window.gitGraph.openRecent(p));
      $('rlist').append(b);
    }
  });
}
