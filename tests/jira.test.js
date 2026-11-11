// Jira logic with Jira faked (no network). Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jira from '../desktop/jira.js';

function fakeFetch(...answers) {
  const calls = [];
  const f = async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
    const [status, body] = answers.shift();
    return { ok: status < 400, status, statusText: 'X', json: async () => body };
  };
  f.calls = calls;
  return f;
}
const CREDS = { site: 'https://acme.atlassian.net', email: 'me@acme.io', token: 'tok' };

test('normalizeSite accepts a name, a host or a pasted URL', () => {
  assert.equal(jira.normalizeSite('acme'), 'https://acme.atlassian.net');
  assert.equal(jira.normalizeSite(' Acme.Atlassian.net '), 'https://acme.atlassian.net');
  assert.equal(jira.normalizeSite('https://acme.atlassian.net/jira/software/projects/CPQ/boards/1'), 'https://acme.atlassian.net');
  assert.throws(() => jira.normalizeSite('http://acme.atlassian.net'), /https/);
  assert.throws(() => jira.normalizeSite(''), /Enter your Jira site/);
});

test('whoami sends basic auth and explains a rejected token', async () => {
  const f = fakeFetch([200, { accountId: 'a1', displayName: 'Marcos' }]);
  assert.deepEqual(await jira.whoami(CREDS, f), { accountId: 'a1', name: 'Marcos' });
  assert.equal(f.calls[0].url, 'https://acme.atlassian.net/rest/api/3/myself');
  assert.equal(f.calls[0].auth, 'Basic ' + Buffer.from('me@acme.io:tok').toString('base64'));
  await assert.rejects(jira.whoami(CREDS, fakeFetch([401, {}])), /didn't accept/);
  await assert.rejects(jira.whoami(CREDS, fakeFetch([404, {}])), /No Jira at/);
});

test('myIssues asks for open issues assigned to me and maps them', async () => {
  const f = fakeFetch([200, { issues: [{
    key: 'CPQ-571',
    fields: {
      summary: 'Display Cost Price', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
      priority: { name: 'High' }, issuetype: { name: 'Story', subtask: false }, updated: '2026-11-10T10:00:00.000+0000',
      project: { key: 'CPQ', name: 'CPQ' },
    },
  }] }]);
  const [i] = await jira.myIssues(CREDS, f);
  assert.equal(f.calls[0].url, 'https://acme.atlassian.net/rest/api/3/search/jql');
  assert.equal(f.calls[0].method, 'POST');
  assert.equal(f.calls[0].body.jql, jira.MY_ISSUES_JQL);
  assert.deepEqual([i.key, i.status, i.statusCat, i.type, i.project, i.url],
    ['CPQ-571', 'In Progress', 'indeterminate', 'Story', 'CPQ', 'https://acme.atlassian.net/browse/CPQ-571']);
  assert.equal(i.updated, Date.parse('2026-11-10T10:00:00.000Z'));
});

test('boards lists every page', async () => {
  const f = fakeFetch(
    [200, { values: [{ id: 1, name: 'KAN board', type: 'scrum', location: { projectKey: 'CPQ', projectName: 'CPQ 2.0' } }], isLast: false }],
    [200, { values: [{ id: 2, name: 'Ops', type: 'kanban' }], isLast: true }]);
  assert.deepEqual(await jira.boards(CREDS, f), [
    { id: 1, name: 'KAN board', type: 'scrum', project: 'CPQ', projectName: 'CPQ 2.0' }, { id: 2, name: 'Ops', type: 'kanban', project: '', projectName: '' }]);
  assert.match(f.calls[0].url, /\/rest\/agile\/1\.0\/board\?startAt=0&maxResults=100$/);
  assert.match(f.calls[1].url, /startAt=1&/);
});

test('boardBacklog: active sprint first, then future, then the backlog', async () => {
  const issue = (key, cat) => ({ key, fields: { summary: key, status: { name: cat, statusCategory: { key: cat } }, assignee: { displayName: 'Ana', accountId: 'x' } } });
  const f = fakeFetch(
    [200, { values: [{ id: 9, name: 'Sprint 13', state: 'future' }, { id: 8, name: 'Sprint 12', state: 'active', startDate: '2026-11-03T09:00:00.000Z', endDate: '2026-11-17T09:00:00.000Z', goal: 'Prices' }], isLast: true }],
    [200, { issues: [issue('CPQ-1', 'indeterminate'), issue('CPQ-2', 'done')], total: 2 }], // sprint 12 (active, asked first)
    [200, { issues: [issue('CPQ-3', 'new')], total: 1 }], // sprint 13
    [200, { issues: [issue('CPQ-4', 'new')], total: 1 }]); // backlog
  const r = await jira.boardBacklog(CREDS, 5, f);
  assert.deepEqual(r.sprints.map(s => [s.name, s.state, s.issues.map(i => i.key)]), [['Sprint 12', 'active', ['CPQ-1', 'CPQ-2']], ['Sprint 13', 'future', ['CPQ-3']]]);
  assert.equal(r.sprints[0].goal, 'Prices');
  assert.equal(r.sprints[0].end, Date.parse('2026-11-17T09:00:00.000Z'));
  assert.deepEqual(r.backlog.map(i => [i.key, i.assignee.name]), [['CPQ-4', 'Ana']]);
  assert.match(f.calls[0].url, /\/board\/5\/sprint\?state=active,future/);
  assert.match(f.calls[1].url, /\/board\/5\/sprint\/8\/issue\?fields=summary,/);
  assert.match(f.calls[3].url, /\/board\/5\/backlog\?fields=/);
});

test('boardBacklog on a kanban board (no sprints) returns just the backlog', async () => {
  const f = fakeFetch([400, { errorMessages: ['The board does not support sprints'] }], [200, { issues: [{ key: 'OPS-1', fields: {} }], total: 1 }]);
  const r = await jira.boardBacklog(CREDS, 2, f);
  assert.deepEqual([r.sprints, r.backlog.map(i => i.key)], [[], ['OPS-1']]);
});

test('issueDetail maps details, links, sub-tasks and newest comments first', async () => {
  const f = fakeFetch([200, {
    key: 'CPQ-571',
    fields: {
      summary: 'Prices', status: { name: 'QA', statusCategory: { key: 'indeterminate' } }, issuetype: { name: 'Story' },
      reporter: { displayName: 'Steve' }, assignee: { displayName: 'Marcos', accountId: 'm' }, labels: ['pricing'],
      components: [{ name: 'Quotes' }], fixVersions: [{ name: '1.7.6' }], created: '2026-11-01T10:00:00.000+0000',
      subtasks: [{ key: 'CPQ-572', fields: { summary: 'API', status: { name: 'Done', statusCategory: { key: 'done' } }, issuetype: { name: 'Sub-task' } } }],
      issuelinks: [{ type: { inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'CPQ-500', fields: { summary: 'Base' } } }],
      comment: { total: 2, comments: [{ author: { displayName: 'A' }, created: '2026-11-02T10:00:00.000+0000' }, { author: { displayName: 'B' }, created: '2026-11-03T10:00:00.000+0000' }] },
    },
    renderedFields: { description: '<p>Show <b>both</b></p>', comment: { comments: [{ body: '<p>first</p>' }, { body: '<p>second</p>' }] } },
  }]);
  const d = await jira.issueDetail(CREDS, 'CPQ-571', f);
  assert.match(f.calls[0].url, /\/rest\/api\/3\/issue\/CPQ-571\?fields=.*comment&expand=renderedFields$/);
  assert.deepEqual([d.reporter.name, d.assignee.name, d.labels, d.components, d.fixVersions], ['Steve', 'Marcos', ['pricing'], ['Quotes'], ['1.7.6']]);
  assert.equal(d.descriptionHtml, '<p>Show <b>both</b></p>');
  assert.deepEqual(d.subtasks.map(s => [s.key, s.statusCat]), [['CPQ-572', 'done']]);
  assert.deepEqual(d.links.map(l => [l.label, l.key]), [['is blocked by', 'CPQ-500']]);
  assert.deepEqual(d.comments.map(c => [c.author, c.html]), [['B', '<p>second</p>'], ['A', '<p>first</p>']]);
  await assert.rejects(jira.issueDetail(CREDS, '../x', fakeFetch()), /not an issue key/);
});

test('keyFromBranch finds the key the way branchName writes it', () => {
  assert.equal(jira.keyFromBranch('feature/CPQ-571-fix-total'), 'CPQ-571');
  assert.equal(jira.keyFromBranch('CPQ-571-Display-Cost-Price'), 'CPQ-571');
  assert.equal(jira.keyFromBranch('bugfix/OPS_2-12'), 'OPS_2-12');
  assert.equal(jira.keyFromBranch('story/CPQ-9'), 'CPQ-9');
  assert.equal(jira.keyFromBranch('CPQ-1-then-CPQ-2'), 'CPQ-1');
  // the template's own output round-trips
  const issue = { key: 'AB-77', summary: 'Do the thing', type: 'Bug' };
  for (const t of [undefined, 'feature/{key}-{summary}', '{type}/{key}', '{summary}-{key}']) assert.equal(jira.keyFromBranch(jira.branchName(issue, t)), 'AB-77');
  for (const b of ['main', 'dev', 'release-2', 'feature/cpq-571-lowercase', 'xCPQ-571', 'CPQ-0', 'v1.2-3', '', null]) assert.equal(jira.keyFromBranch(b), null, String(b));
});

test('issueStatuses: one JQL search for many keys, mapped by key', async () => {
  const f = fakeFetch([200, { issues: [
    { key: 'CPQ-1', fields: { summary: 'One', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } },
    { key: 'CPQ-2', fields: { summary: 'Two', status: { name: 'Done', statusCategory: { key: 'done' } }, assignee: { displayName: 'Ana' } } },
  ] }]);
  const r = await jira.issueStatuses(CREDS, ['CPQ-1', 'CPQ-2', 'CPQ-1', 'not a key'], f);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].body.jql, 'key in (CPQ-1,CPQ-2)');
  assert.deepEqual(Object.keys(r), ['CPQ-1', 'CPQ-2']);
  assert.deepEqual([r['CPQ-1'].status, r['CPQ-1'].statusCat, r['CPQ-2'].statusCat, r['CPQ-2'].assignee.name], ['In Progress', 'indeterminate', 'done', 'Ana']);
  assert.deepEqual(await jira.issueStatuses(CREDS, [], fakeFetch()), {});
});

test('issueStatuses drops keys Jira refuses and asks again', async () => {
  const f = fakeFetch(
    [400, { errorMessages: ["An issue with key 'CPQ-9999' does not exist for field 'key'.", "The issue key 'ZZZ-1' for field 'key' is invalid."] }],
    [200, { issues: [{ key: 'CPQ-1', fields: { status: { name: 'To Do', statusCategory: { key: 'new' } } } }] }]);
  const r = await jira.issueStatuses(CREDS, ['CPQ-1', 'CPQ-9999', 'ZZZ-1'], f);
  assert.equal(f.calls[1].body.jql, 'key in (CPQ-1)');
  assert.deepEqual(Object.keys(r), ['CPQ-1']);
  // an error that names no key is not swallowed
  await assert.rejects(jira.issueStatuses(CREDS, ['CPQ-1'], fakeFetch([400, { errorMessages: ['Something else'] }])), /Something else/);
});

test('transitions lists available moves; transition applies one', async () => {
  const f = fakeFetch([200, { transitions: [
    { id: '21', name: 'Start progress', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
    { id: '31', name: 'Ready for review', to: { name: 'Code Review', statusCategory: { key: 'indeterminate' } } },
    { id: '41', name: 'Hidden', isAvailable: false, to: { name: 'Done' } },
  ] }], [204, null]);
  const list = await jira.transitions(CREDS, 'CPQ-571', f);
  assert.match(f.calls[0].url, /\/rest\/api\/3\/issue\/CPQ-571\/transitions$/);
  assert.deepEqual(list.map(t => [t.id, t.name, t.to, t.toCat]), [['21', 'Start progress', 'In Progress', 'indeterminate'], ['31', 'Ready for review', 'Code Review', 'indeterminate']]);
  await jira.transition(CREDS, 'CPQ-571', '31', f);
  assert.equal(f.calls[1].method, 'POST');
  assert.deepEqual(f.calls[1].body, { transition: { id: '31' } });
  await assert.rejects(jira.transitions(CREDS, 'cpq/../x', fakeFetch()), /not an issue key/);
  await assert.rejects(jira.transition(CREDS, 'CPQ-1', 'x', fakeFetch()), /Choose a transition/);
  // by transition name first, else by the status it leads to, any case
  assert.equal(jira.pickTransition(list, 'ready for review').id, '31');
  assert.equal(jira.pickTransition(list, 'Code review').id, '31');
  assert.equal(jira.pickTransition(list, 'Done'), null);
  assert.equal(jira.pickTransition(list, ''), null);
});

test('moveIssueTo moves after a push, or says why not', async () => {
  const st = name => [200, { issues: [{ key: 'CPQ-571', fields: { status: { name, statusCategory: { key: 'indeterminate' } } } }] }];
  const tr = [200, { transitions: [{ id: '31', name: 'Ready for review', to: { name: 'Code Review' } }] }];
  const f = fakeFetch(st('In Progress'), tr, [204, null]);
  assert.deepEqual(await jira.moveIssueTo(CREDS, 'CPQ-571', 'Code Review', f), { moved: true, from: 'In Progress', to: 'Code Review' });
  assert.deepEqual(f.calls[2].body, { transition: { id: '31' } });
  const already = await jira.moveIssueTo(CREDS, 'CPQ-571', 'code review', fakeFetch(st('Code Review')));
  assert.deepEqual([already.moved, already.reason], [false, 'CPQ-571 is already Code Review']);
  const cant = await jira.moveIssueTo(CREDS, 'CPQ-571', 'Done', fakeFetch(st('In Progress'), tr));
  assert.match(cant.reason, /can't move to "Done"/);
  const gone = await jira.moveIssueTo(CREDS, 'CPQ-571', 'Done', fakeFetch([200, { issues: [] }]));
  assert.match(gone.reason, /not in Jira/);
});

test('branchName follows the template and stays a valid git branch name', () => {
  const issue = { key: 'CPQ-571', summary: 'Display Cost Price and Sell Price on Quote Items', type: 'Story', project: 'CPQ' };
  assert.equal(jira.branchName(issue), 'CPQ-571-Display-Cost-Price-and-Sell-Price-on-Quote-Items');
  assert.equal(jira.branchName(issue, 'feature/{key}-{summary}', 0), 'feature/CPQ-571-display-cost-price-and-sell-price-on-quote-items');
  assert.equal(jira.branchName(issue, '{type}/{key}', 0), 'story/CPQ-571');
  // cut at a word boundary
  assert.equal(jira.branchName(issue, undefined, 30), 'CPQ-571-Display-Cost-Price');
  // accents, punctuation, characters git refuses
  assert.equal(jira.branchName({ key: 'CPQ-9', summary: 'Preço: "não" funciona?! [urgent] ~v2..3' }, undefined, 0),
    'CPQ-9-Preco-nao-funciona-urgent-v2-3');
  assert.equal(jira.branchName({ key: 'CPQ-1', summary: '' }), 'CPQ-1');
  assert.equal(jira.branchName({ key: 'CPQ-2', summary: 'x' }, '.{key}.lock/ {summary} '), 'CPQ-2/x');
});
