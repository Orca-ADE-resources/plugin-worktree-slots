import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAgents, describeOrca } from '../src/agents.mjs';

const WORKSPACES = [
  { id: 'ws-a', name: 'Leaderboard', project: 'server', path: 'G:/code-server', hostId: 'local' },
  { id: 'ws-b', name: 'feature/DS-1861', project: 'server', path: 'G:/code-server', hostId: 'local' },
  { id: 'ws-c', name: 'Mods', project: 'mods', path: 'C:/mods', hostId: null },
];
const SESSIONS = [
  { sessionId: 's-ldb', cwd: 'G:\\code-server' },
  { sessionId: 's-mods', cwd: 'C:\\mods' },
  { sessionId: 's-term', cwd: 'C:\\mods' },
];

test('an agent names the session with its id, even where two workspaces share a folder', () => {
  const named = describeOrca(SESSIONS, WORKSPACES, [
    { workspaceId: 'ws-b', terminalId: 't-1', title: 'Leaderboard tiếp nối', agent: 'claude', state: 'working', sessionId: 's-ldb' },
  ]);
  assert.equal(named.get('s-ldb').name, 'feature/DS-1861');
  assert.equal(named.get('s-ldb').title, 'Leaderboard tiếp nối');
  assert.equal(named.has('s-mods'), false);
});

test('an agent with no session id yet pairs with the one unclaimed session in its folder, never a guess', () => {
  const agents = [
    { workspaceId: 'ws-c', terminalId: 't-2', title: 'Sidebar dock', agent: 'claude', state: 'done', sessionId: 's-mods' },
    { workspaceId: 'ws-c', terminalId: 't-3', title: 'New chat', agent: 'claude', state: 'working', sessionId: null },
  ];
  const named = describeOrca(SESSIONS, WORKSPACES, agents);
  assert.equal(named.get('s-mods').terminalId, 't-2');
  assert.equal(named.get('s-term').terminalId, 't-3');

  const twoUnclaimed = describeOrca(SESSIONS, WORKSPACES, [agents[1]]);
  assert.equal(twoUnclaimed.has('s-mods'), false);
  assert.equal(twoUnclaimed.has('s-term'), false);
});

test('without agents a session takes the workspace at its folder only when there is just one', () => {
  const named = describeOrca(SESSIONS, WORKSPACES, [], { hasAgents: false });
  assert.equal(named.has('s-ldb'), false);
  assert.equal(named.get('s-mods').name, 'Mods');
  assert.equal(named.get('s-mods').terminalId, null);
  assert.equal(describeOrca(SESSIONS, WORKSPACES, []).size, 0);
});

test('agents are asked once per workspace a session works in, then kept a few seconds', async () => {
  let time = 0;
  const asked = [];
  const host = { call: async (method, params) => (asked.push(params.workspaceId), { agents: [] }) };
  const agents = createAgents(host, { now: () => time });
  await agents.list(WORKSPACES, [{ sessionId: 'x', cwd: 'C:\\mods\\sub' }]);
  await agents.list(WORKSPACES, [{ sessionId: 'x', cwd: 'C:\\mods\\sub' }]);
  assert.deepEqual(asked, ['ws-c']);
  time += 60_000;
  await agents.list(WORKSPACES, [{ sessionId: 'x', cwd: 'C:\\mods\\sub' }]);
  assert.deepEqual(asked, ['ws-c', 'ws-c']);
});

test('an Orca without agents.list is not asked', async () => {
  const host = { has: () => false, call: async () => assert.fail('called') };
  const agents = createAgents(host);
  assert.deepEqual(await agents.list(WORKSPACES, SESSIONS), []);
  assert.match(agents.lastError(), /unknown_method/);
});
