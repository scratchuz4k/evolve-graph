// Desktop app only: Open in VS Code / terminal / Explorer for the repository (header buttons) and
// for files (right-click in the commit drawer, the working tree panel and the diff view).
// The Electron shell does the launching; this only sends the path as git reports it.

export function initOpenIn({ S, $, showMenu }) {
  const gg = window.gitGraph;
  if (!gg || !gg.openIn) return;
  let editor = 'VS Code';
  const info = async rels => {
    try { const r = await gg.openInfo(rels || []); if (r) editor = r.editor; return r; } catch { return null; }
  };
  const go = (what, rel, line) => gg.openIn(what, rel, line); // problems show as a message box

  // header: editor, terminal and Explorer buttons next to the repository name
  const bar = $('#openin');
  bar.hidden = false;
  const titles = () => {
    bar.querySelector('[data-open="editor"]').title = `Open the repository in ${editor} (Ctrl+Shift+E)`;
  };
  info().then(titles);
  bar.addEventListener('click', e => { const b = e.target.closest('[data-open]'); if (b) go(b.dataset.open); });
  addEventListener('focus', () => info().then(titles)); // the editor may have been changed in the menu

  const fileItems = async (f, line) => {
    const r = await info([f.path]);
    const here = !!(r && r.exists[0]);
    const gone = here ? '' : ' (not in working tree)';
    return [
      { label: (line ? `Open in ${editor} at line ${line}` : `Open in ${editor}`) + gone, disabled: !here, action: () => go('editor', f.path, line) },
      { label: 'Show in Explorer' + gone, disabled: !here, action: () => go('explorer', f.path) },
    ];
  };

  // a file in the commit drawer / working tree panel
  $('#detail').addEventListener('contextmenu', async e => {
    const li = e.target.closest('li[data-f]'), f = li && S.detail && S.detail.files[+li.dataset.f];
    if (!f) return;
    e.preventDefault();
    const { clientX: x, clientY: y } = e;
    showMenu(x, y, await fileItems(f));
  });

  // a line in the diff view: open the file there (deleted lines go to the line after them)
  $('#dbody').addEventListener('contextmenu', async e => {
    const tr = e.target.closest('tr');
    const li = document.querySelector('#detail .files li.on'), f = li && S.detail && S.detail.files[+li.dataset.f];
    if (!tr || !f) return;
    e.preventDefault();
    let line = null;
    for (let r = tr; r && !line; r = r.nextElementSibling) line = +(r.children[1] && r.children[1].textContent) || null;
    for (let r = tr; r && !line; r = r.previousElementSibling) line = +(r.children[1] && r.children[1].textContent) || null;
    const { clientX: x, clientY: y } = e;
    showMenu(x, y, await fileItems(f, line));
  });
}
