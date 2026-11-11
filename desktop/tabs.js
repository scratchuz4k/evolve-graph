// Tab bar: renders the tab list main.js sends, and sends back clicks, closes and reorders.
const tabsEl = document.getElementById('tabs');
let tabs = [], dragId = null;

const SIDE = { wsl: 'WSL', windows: 'WIN' };

window.tabsApi.onState(s => { tabs = s.tabs; render(); });

function render() {
  tabsEl.textContent = '';
  for (const t of tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.active ? ' active' : '');
    el.dataset.id = t.id;
    el.draggable = true;
    el.title = [t.repo || 'New tab', t.branch && `branch: ${t.branch}`, t.op && `${t.op} in progress`,
      t.side && (t.side === 'wsl' ? 'git runs in WSL' : t.side === 'windows' ? 'git runs on Windows' : ''),
      t.status === 'error' && 'could not open'].filter(Boolean).join('\n');
    if (t.status === 'loading') el.append(span('dot load'));
    else if (t.status === 'error') el.append(span('dot err'));
    else if (t.op) el.append(span('dot op'));
    const name = span('name');
    name.textContent = t.title;
    el.append(name);
    if (SIDE[t.side]) { const s = span('side'); s.textContent = SIDE[t.side]; el.append(s); }
    const x = document.createElement('button');
    x.className = 'x';
    x.title = 'Close tab (Ctrl+W)';
    x.textContent = '×';
    el.append(x);
    tabsEl.append(el);
  }
}
function span(cls) { const s = document.createElement('span'); s.className = cls; return s; }
const tabId = e => { const el = e.target.closest('.tab'); return el ? +el.dataset.id : null; };

tabsEl.addEventListener('mousedown', e => {
  const id = tabId(e);
  if (id === null) return;
  if (e.button === 1) { e.preventDefault(); window.tabsApi.close(id); return; } // middle click
  if (e.button === 0 && !e.target.closest('.x')) window.tabsApi.activate(id);
});
tabsEl.addEventListener('click', e => {
  const id = tabId(e);
  if (id !== null && e.target.closest('.x')) window.tabsApi.close(id);
});
document.getElementById('add').addEventListener('click', () => window.tabsApi.add());
document.getElementById('fill').addEventListener('dblclick', () => window.tabsApi.add());

// drag to reorder
const clearMarks = () => document.querySelectorAll('.drop-before,.drop-after,.dragging').forEach(el => el.classList.remove('drop-before', 'drop-after', 'dragging'));
tabsEl.addEventListener('dragstart', e => {
  dragId = tabId(e);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(dragId));
  e.target.closest('.tab').classList.add('dragging');
});
tabsEl.addEventListener('dragover', e => {
  const el = e.target.closest('.tab');
  if (dragId === null || !el || +el.dataset.id === dragId) return;
  e.preventDefault();
  const r = el.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
  document.querySelectorAll('.drop-before,.drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after'));
  el.classList.add(after ? 'drop-after' : 'drop-before');
});
tabsEl.addEventListener('drop', e => {
  const el = e.target.closest('.tab');
  if (dragId === null || !el) return;
  e.preventDefault();
  const r = el.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
  const from = tabs.findIndex(t => t.id === dragId);
  let to = tabs.findIndex(t => t.id === +el.dataset.id) + (after ? 1 : 0);
  if (from < to) to--; // the dragged tab leaves its old slot first
  if (from !== to) window.tabsApi.move(dragId, to);
  dragId = null;
  clearMarks();
});
tabsEl.addEventListener('dragend', () => { dragId = null; clearMarks(); });
