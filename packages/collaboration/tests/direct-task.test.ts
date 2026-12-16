import { realpath, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { TaskServiceClient, WorkerCollaboration } from '../src';
import { httpServer, snapshot } from './helpers';

const clean: Array<() => unknown> = [];
afterEach(async () => { for (const fn of clean.splice(0)) await fn(); });
const headers = (roomId = '!task:server', teamId: string | null = 'team', taskScope?: string) => ({
  'X-AgentCore-Collaboration-Context': Buffer.from(JSON.stringify({
    version: 1, roomId, teamId, taskScope, roomKind: 'task', eventId: '$assignment',
  })).toString('base64url'),
});

const workspaceHeaders = headers('!task:server', null, 'workspace');
const withoutTeam = () => ({ ...snapshot(), teams: {}, defaultTeamName: undefined });

async function fixture(workspace = false, identity: typeof snapshot = workspace ? withoutTeam : snapshot) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'team-direct-')));
  const task: Record<string, unknown> = { taskId: 't', teamId: workspace ? null : 'tm-123', roomId: '!task:server',
    assignedTo: { userId: '@worker:server' }, executionMode: 'direct', status: 'pending' };
  const writes: { path: string; body: string; key?: string }[] = [];
  const server = await httpServer(async (req, res) => {
    expect(req.headers.authorization).toBe('Bearer test-token');
    if (req.method === 'GET' && req.url === '/v1/tasks/t') { res.end(JSON.stringify(task)); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    writes.push({ path: req.method + ' ' + req.url, body, key: req.headers['idempotency-key'] as string });
    res.end('{"ok":true}');
  });
  const client = new TaskServiceClient({ endpointProvider: () => server.url, tokenProvider: () => 'test-token' });
  clean.push(() => client.close(), server.close, () => rm(root, { recursive: true, force: true }));
  const worker = new WorkerCollaboration(identity, client, root);
  const call = (name: string, input = {}, context = workspace ? workspaceHeaders : headers()) => worker.requestContext(context,
    () => worker.tools().find(t => t.name === 'agentteams_' + name)!.invoke({ task_id: 't', ...input }));
  return { task, writes, root, call };
}

it.each([false, true])('uses Task routes, trusted event IDs, idempotency and Task-owned uploads (workspace=%s)', async workspace => {
  const { task, writes, root, call } = await fixture(workspace);
  const ok = { ok: true };
  expect(await call('start_task', { event_id: 'untrusted' })).toMatchObject(ok);
  expect(await call('start_task')).toMatchObject(ok);
  expect(writes[0]!.key).toMatch(/^agentcore-/);
  expect(writes[1]!.key).toBe(writes[0]!.key);
  task.status = 'running';
  expect(await call('report_task_progress', { content: { summary: 'step' } })).toMatchObject(ok);
  expect(await call('block_task', { reason: 'input', evidence: { field: 'month' } })).toMatchObject(ok);
  expect(await call('fail_task', { reason: 'fatal' })).toMatchObject(ok);
  expect(await call('submit_task_result', { summary: 'report', file_refs: ['ref'] })).toMatchObject(ok);
  expect(writes.map(w => w.path)).toEqual(['start', 'start', 'events', 'block', 'fail', 'results'].map(a => 'POST /v1/tasks/t/' + a));
  for (const write of writes) {
    expect(write.key).toMatch(/^agentcore-/);
    expect(JSON.parse(write.body).relatedRoomMessageId).toBe('$assignment');
  }
  expect(JSON.parse(writes[2]!.body)).toMatchObject({ type: 'task_progressed', content: { summary: 'step' } });
  expect(JSON.parse(writes[3]!.body).content).toEqual({ reason: 'input', evidence: { field: 'month' } });
  expect(JSON.parse(writes[4]!.body).content).toEqual({ reason: 'fatal' });
  expect(JSON.parse(writes[5]!.body)).toMatchObject({ summary: 'report', fileRefs: ['ref'] });
  await writeFile(join(root, 'local.txt'), 'from disk');
  expect(await call('write_task_file', { path: 'result/a', content: 'inline' })).toMatchObject(ok);
  expect(await call('write_task_file_from_path', { path: 'result/b', local_path: 'local.txt' })).toMatchObject(ok);
  expect(writes[6]).toMatchObject({ path: 'PUT /v1/tasks/t/files?path=result%2Fa', body: expect.stringContaining('inline') });
  expect(writes[7]!.body).toContain('from disk');
  expect(await call('write_task_file_from_path', { path: 'result/b', local_path: '../local.txt' })).toMatchObject({ ok: false });
  expect(writes).toHaveLength(8);
});

it('rejects unrelated assignments, wrong rooms, invalid states and stale notifications before writing', async () => {
  const { task, writes, call } = await fixture();
  expect(await call('start_task', {}, {} as ReturnType<typeof headers>)).toMatchObject({ ok: false });
  expect(await call('start_task', {}, headers('!other'))).toMatchObject({ ok: false });
  expect(await call('start_task', {}, headers('!task:server', 'unknown'))).toMatchObject({ ok: false });
  expect(await call('submit_task_result', { summary: 'early' })).toMatchObject({ ok: false });
  for (const patch of [{ executionMode: 'orchestrated' }, { teamId: null }, { taskId: 'other' },
    { assignedTo: { userId: '@worker:other' } }, { archiveStatus: 'archived' }, { status: 'running' }]) {
    const initial = { ...task };
    Object.assign(task, patch);
    expect(await call('start_task')).toMatchObject({ ok: false });
    Object.assign(task, initial, { archiveStatus: 'none' });
  }
  for (const status of ['paused', 'blocked', 'cancelled', 'failed', 'completed', 'pending_review']) {
    task.status = status;
    expect(await call('fail_task', { reason: 'stop' })).toMatchObject({ ok: false });
  }
  expect(writes).toEqual([]);
});

it('binds Workspace reads to the current direct assignment and allows terminal state checks', async () => {
  const { call, writes, task } = await fixture(true);
  delete task.teamId;
  task.taskScope = 'workspace';
  task.status = 'completed';
  expect(await call('get_task')).toEqual({ ok: true, data: task });
  expect(await call('start_task')).toMatchObject({ ok: false });
  for (const name of ['list_results', 'list_task_events', 'list_task_files', 'read_task_file']) {
    expect(await call(name, { file_ref: 'ref' })).toMatchObject({ ok: true });
  }
  expect(writes.map(w => w.path.split('?')[0])).toEqual(['results', 'events', 'files', 'files/content'].map(path => 'GET /v1/tasks/t/' + path));
});

it('does not let the only/default Team escape into a concurrent Workspace request', async () => {
  const { call, writes } = await fixture(true, snapshot);
  const [workspace, team, blocked] = await Promise.all([
    call('get_team_context'), call('get_team_context', {}, headers()), call('filesync_list', { path: 'shared' }),
  ]);
  expect(workspace).toEqual({ ok: true, data: { member: { name: 'worker', runtimeName: 'runtime', matrixUserId: '@worker:server' }, teams: [] } });
  expect(team).toMatchObject({ ok: true, data: { defaultTeamName: 'team' } });
  expect(blocked).toMatchObject({ ok: false, code: 'COLLABORATION_TASK_UNAUTHORIZED' });
  for (const name of ['list_tasks', 'get_subtask', 'list_subtasks', 'ack_subtask', 'list_subtask_files',
    'list_results', 'list_task_events', 'filesync_push', 'send_room_file']) {
    expect(await call(name, { subtask_id: 'sub', local_path: 'a', path: 'shared' })).toMatchObject({ ok: false, code: 'COLLABORATION_TASK_UNAUTHORIZED' });
  }
  expect(await call('start_task', {}, headers())).toMatchObject({ ok: false });
  expect(writes).toEqual([]);
  expect(await call('start_task')).toMatchObject({ ok: true });
});

it('denies missing Workspace identity even for an existing Worker', async () => {
  for (const patch of [{ selfMatrixUserId: undefined }, { matrixTokenEnv: undefined }]) {
    const { call, writes } = await fixture(true, () => ({ ...snapshot(), ...patch }));
    for (const name of ['get_team_context', 'get_task', 'start_task']) expect(await call(name)).toMatchObject({ ok: false });
    expect(writes).toEqual([]);
  }
});

it('rejects cross-scope, cross-room and reassigned Workspace requests before reading files or writing', async () => {
  const { call, writes, task } = await fixture(true, snapshot);
  const valid = { ...task };
  for (const patch of [{ teamId: 'tm-123' }, { teamId: '' }, { taskScope: 'team' }, { executionMode: 'orchestrated' },
    { taskId: 'other' }, { assignedTo: { userId: '@worker:other' } }, { roomId: '!other' }]) {
    Object.assign(task, valid, { taskScope: 'workspace' }, patch);
    for (const name of ['get_task', 'list_task_files', 'list_results', 'start_task']) {
      expect(await call(name)).toMatchObject({ ok: false, code: 'COLLABORATION_TASK_UNAUTHORIZED' });
    }
  }
  Object.assign(task, valid, { roomId: null });
  expect(await call('get_task')).toMatchObject({ ok: false, retryable: true });
  Object.assign(task, valid, { archiveStatus: 'archived' });
  expect(await call('start_task')).toMatchObject({ ok: false });
  expect(writes).toEqual([]);
});
