import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import * as server from 'alibabacloud-agentcore-sdk/server';
import * as addon from 'alibabacloud-agentcore-collaboration';

const require = createRequire(import.meta.url);
const cjsServer = require('alibabacloud-agentcore-sdk/server');
const cjsAddon = require('alibabacloud-agentcore-collaboration');
const legacyAddon = process.argv[2] === 'addon';
const legacyName = legacyAddon ? 'alibabacloud-agentcore-collaboration' : 'alibabacloud-agentcore-sdk';
const manifest = JSON.parse(readFileSync('node_modules/' + legacyName + '/package.json', 'utf8'));
assert.equal(manifest.version, process.argv[3]);

function headers(scope) {
  const data = { version: 1, roomKind: 'task', roomId: '!room', eventId: '$assignment', ...scope };
  return { 'x-agentcore-collaboration-context': Buffer.from(JSON.stringify(data)).toString('base64url') };
}
const workspace = headers({ taskScope: 'workspace' });
const team = headers({ teamId: 'team' });

async function check({ AgentCoreServer }, { WorkerCollaboration }, memberships) {
  const teams = Object.fromEntries(memberships.map(name => [name, { name, role: 'worker', members: [] }]));
  const snapshot = { selfName: 'worker', runtimeName: 'runtime', selfMatrixUserId: '@worker:local', matrixTokenEnv: 'TOKEN', teams };
  const fileCalls = [];
  const client = {
    listTeamFiles: async (_, name) => { fileCalls.push(name); return { items: [] }; },
    getSubtask: async () => ({ taskId: 'task' }),
    getTask: async () => ({ roomId: '!room', taskId: 'task' }),
    ackSubtask: async () => ({ accepted: true }),
  };
  const worker = new WorkerCollaboration(() => snapshot, client, process.cwd());
  const tools = worker.tools();
  assert.equal(tools.some(t => t.name === 'agentteams_start_task'), !legacyAddon);
  const call = (name, args = {}) => tools.find(t => t.name === 'agentteams_' + name).invoke(args);
  const read = () => Promise.all([call('get_team_context'), call('filesync_list', { path: 'shared' })]);
  const app = new AgentCoreServer({ invoke: async () => JSON.stringify(await read()) });
  const request = async headers => {
    const response = await app.app.request('/openai/v1/chat/completions', {
      method: 'POST', headers, body: '{"messages":[]}',
    });
    return response.json();
  };
  const result = await request(workspace);
  if (legacyAddon) {
    const fromServer = JSON.parse(result.choices[0].message.content);
    const fromCustomServer = await worker.requestContext(workspace, read);
    for (const results of [fromServer, fromCustomServer]) {
      for (const tool of results) {
        assert.equal(tool.ok, false);
        assert.equal(tool.code, 'COLLABORATION_TASK_UNAUTHORIZED');
        assert.equal(tool.data, undefined);
      }
    }
  } else {
    // The published Core rejects teamless Task Rooms at the HTTP boundary.
    assert.equal(result.error.code, 'COLLABORATION_CONTEXT_INVALID');
    assert.throws(() => worker.requestContext(workspace, read), { code: 'COLLABORATION_CONTEXT_INVALID' });
  }
  assert.deepEqual(fileCalls, []);

  // Reuse the same tools with a legacy Team header, without taskScope.
  const [identity, files] = JSON.parse((await request(team)).choices[0].message.content);
  assert.deepEqual(identity.data.teams.map(t => t.name), memberships);
  assert.equal(files.ok, true);
  assert.deepEqual(fileCalls, ['team']);
  const ack = await worker.requestContext(team, () => call('ack_subtask', { subtask_id: 'sub' }));
  assert.deepEqual(ack, { ok: true, data: { accepted: true } });
}

for (const members of [['team'], ['team', 'other']]) {
  await check(server, addon, members);
  await check(cjsServer, cjsAddon, members);
  if (legacyAddon) {
    await check(server, cjsAddon, members);
    await check(cjsServer, addon, members);
  }
}
