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
