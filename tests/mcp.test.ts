import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { ListToolsRequestSchema, CallToolRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import {
  Server as ModernServer,
  createMcpHandler,
  ProtocolError as ServerProtocolError,
  INVALID_PARAMS,
} from '@modelcontextprotocol/server';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { MCPClient, ProtocolError, SdkError, SdkHttpError, mcpServerURL } from '../src/mcp';
import { ConfigError } from '../src/errors';
import { parseAgentConfigMapping } from '../src/runtime/config';
import { configMapping, httpServer } from './helpers';
import { nullLogger, type LogFields } from '../src/logging';
import { RequestContext, currentContext, useContext } from '../src/runtime/context';
import { AgentCoreServer } from '../src/server';
import { AgentInvoker } from '../src/server/invoker';

const endpoints: Array<Awaited<ReturnType<typeof httpServer>>> = [];
const servers: Server[] = [];
const clients: MCPClient[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((c) => c.close())); await Promise.all(servers.splice(0).map((s) => s.close())); await Promise.all(endpoints.splice(0).map((s) => s.close())); });

it('isolates WAT sessions on a shared managed client and uses the caller of discovered tools', async () => {
  const f = await fixture();
  const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = f.url;
  const descriptor = { mcpServerId: 'search-id', name: 'search', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' };
  const client = MCPClient.platform(parseAgentConfigMapping(mapping), descriptor); clients.push(client);
  const tools = await useContext(new RequestContext({ 'X-AgentCore-Accessor-WAT': 'user-a' }), () => client.listTools());
  await Promise.all(['user-b', 'user-c'].map((wat) => useContext(
    new RequestContext({ 'X-AgentCore-Accessor-WAT': wat }), () => tools[0]!.invoke({ value: wat }))));
  await client.callTool('echo', {});
  expect(f.calls.filter((call) => call.rpc === 'tools/call').map((call) => call.wat).sort()).toEqual(['user-b', 'user-c', undefined].sort());
  expect(f.calls.filter((call) => call.rpc === 'initialize').map((call) => call.wat)).toEqual(['user-a', 'user-b', 'user-c', undefined]);
  expect(f.calls.every((call) => call.authorization === 'Bearer consumer-secret')).toBe(true);
});

it.each(['X-AgentCore-Accessor-WAT', 'x-agentcore-accessor-jwt', 'X-AgentCore-Accessor-MatrixID'])(
  'rejects fixed accessor header %s', (name) => {
    expect(() => MCPClient.platform(parseAgentConfigMapping(configMapping()),
      { mcpServerId: 'search-id', name: 'search', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' }, { headers: { [name]: 'forged' } })).toThrow('protected');
  });

it('forwards each HTTP invocation WAT through a streaming handler to a shared managed MCP client', async () => {
  const f = await fixture();
  const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = f.url;
  const client = MCPClient.platform(parseAgentConfigMapping(mapping),
    { mcpServerId: 'search-id', name: 'search', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' }); clients.push(client);
  const tools = await client.listTools();
  const agent = new AgentCoreServer({ invoke: async function* () {
    await tools[0]!.invoke({ phase: 'first' });
    yield 'first';
    await Promise.resolve();
    await tools[0]!.invoke({ phase: 'second' });
    yield 'second';
  } });
  const url = await agent.start({ port: 0, hostname: '127.0.0.1' });
  try {
    await Promise.all(['wat-a', 'wat-b'].map(async (wat) => {
      const response = await fetch(url + '/openai/v1/chat/completions', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AgentCore-Accessor-WAT': wat },
        body: JSON.stringify({ messages: [], stream: true }) });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('second');
    }));
    expect(f.calls.filter((call) => call.rpc === 'tools/call').map((call) => call.wat).sort())
      .toEqual(['wat-a', 'wat-a', 'wat-b', 'wat-b']);
    expect(currentContext(false)).toBeUndefined();
  } finally { await agent.close(); }
});

it('reuses each request session with concurrent per-call headers, then terminates it without leaking headers', async () => {
  const f = await fixture();
  const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = f.url;
  const client = MCPClient.platform(parseAgentConfigMapping(mapping),
    { mcpServerId: 'search-id', name: 'search', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' }); clients.push(client);
  await Promise.all(['a', 'b'].map(async wat => {
    const context = new RequestContext({ 'X-AgentCore-Accessor-WAT': wat });
    try {
      await useContext(context, async () => {
        await client.listTools();
        await Promise.all(['one', 'two'].map(value => client.callTool('echo', { value }, { headers: { 'X-Call': value } })));
        await client.callTool('echo', {});
        await expect(client.callTool('echo', {}, { headers: { 'X-AgentCore-Accessor-WAT': 'forged' } })).rejects.toThrow('protected');
      });
    } finally { await context.close(); }
  }));
  expect(f.initialized()).toBe(2);
  for (const wat of ['a', 'b']) {
    const calls = f.calls.filter(call => call.wat === wat);
    expect(new Set(calls.filter(call => call.session).map(call => call.session)).size).toBe(1);
    expect(calls.filter(call => call.rpc === 'tools/call').map(call => call.business).sort()).toEqual(['one', 'two', undefined].sort());
    expect(calls.at(-1)?.method).toBe('DELETE');
    expect(calls.at(-1)?.business).toBeUndefined();
  }
});

it.each(['completed', 'failed', 'cancelled'])('terminates the request session when the handler is %s', async finish => {
  const f = await fixture();
  const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = f.url;
  const client = MCPClient.platform(parseAgentConfigMapping(mapping),
    { mcpServerId: 'search-id', name: 'search', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' }); clients.push(client);
  const invoker = new AgentInvoker(async function* () {
    await client.callTool('echo', {});
    yield 'first';
    if (finish === 'failed') throw new Error('handler failed');
    if (finish === 'cancelled') await new Promise(() => undefined);
  });
  const stream = invoker.invokeStream({ protocol: 'openai', messages: [], stream: true,
    rawRequest: new Request('http://localhost', { headers: { 'X-AgentCore-Accessor-WAT': 'wat' } }),
    rawPayload: {}, signal: new AbortController().signal });
  await stream.next();
  expect(f.calls.some(call => call.method === 'DELETE')).toBe(false);
  if (finish === 'failed') await expect(stream.next()).rejects.toThrow('handler failed');
  else if (finish === 'cancelled') await stream.return(undefined);
  else expect((await stream.next()).done).toBe(true);
  expect(f.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
});

it('cancels an in-flight scoped MCP operation on HTTP request abort and closes its session', async () => {
  const f = await fixture({ toolDelay: 200 });
  const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = f.url;
  const client = MCPClient.platform(parseAgentConfigMapping(mapping),
    { mcpServerId: 'search-id', name: 'search', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' }); clients.push(client);
  const abort = new AbortController();
  const invoker = new AgentInvoker(async () => { await client.callTool('echo', {}); return 'done'; });
  const pending = invoker.invoke({ protocol: 'openai', messages: [], stream: false,
    rawRequest: new Request('http://localhost', { headers: { 'X-AgentCore-Accessor-WAT': 'wat' } }),
    rawPayload: {}, signal: abort.signal });
  const failure = expect(pending).rejects.toThrow();
  while (!f.calls.some(call => call.rpc === 'tools/call')) await sleep(1);
  abort.abort();
  await failure;
  expect(f.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
});

function mcpServer(options: { metadataDelay?: number; toolDelay?: number } = {}) {
  const server = new Server({ name: 'real-test-mcp', version: '1' }, { capabilities: { tools: {} } }); servers.push(server);
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    if (options.metadataDelay) await sleep(options.metadataDelay);
    return { tools: [{ name: request.params?.cursor ? 'second' : 'echo', description: 'Echo arguments', inputSchema: { type: 'object' as const } }], nextCursor: request.params?.cursor ? undefined : 'next' };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (options.toolDelay) await sleep(options.toolDelay);
    if (request.params.name === 'invalid') throw new McpError(ErrorCode.InvalidParams, 'bad arguments');
    return { content: [{ type: 'text' as const, text: JSON.stringify(request.params.arguments) }], isError: request.params.name === 'business-error' };
  });
  return server;
}

async function fixture(options: { metadataDelay?: number; toolDelay?: number } = {}) {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const calls: Array<{ path: string; method?: string; authorization?: string; rpc?: string; custom?: string | string[]; wat?: string | string[]; session?: string; business?: string | string[] }> = [];
  let initialized = 0;
  let rejectSession = false;
  const endpoint = await httpServer((req, res) => {
    void (async () => {
      let body = ''; for await (const chunk of req) body += String(chunk);
      const message = body ? JSON.parse(body) as { method?: string } : undefined;
      calls.push({ path: req.url!, method: req.method, authorization: req.headers.authorization, rpc: message?.method, custom: req.headers['x-api-key'], wat: req.headers['x-agentcore-accessor-wat'], session: req.headers['mcp-session-id'] as string | undefined, business: req.headers['x-call'] });
      const id = req.headers['mcp-session-id'] as string | undefined;
      if (id && (rejectSession || !sessions.has(id))) { res.statusCode = 404; res.end('session missing'); return; }
      let transport = id ? sessions.get(id) : undefined;
      if (!transport) {
        if (message?.method !== 'initialize') { res.statusCode = 400; res.end(); return; }
        initialized++;
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true, onsessioninitialized: (sessionId) => { sessions.set(sessionId, transport!); } });
        await mcpServer(options).connect(transport);
      }
      await transport.handleRequest(req, res, message);
    })().catch((error: unknown) => { if (!res.headersSent) res.statusCode = 500; res.end(String(error)); });
  }); endpoints.push(endpoint);
  return { url: endpoint.url, calls, initialized: () => initialized, rejectSession: (reject: boolean) => { rejectSession = reject; } };
}

describe('official MCP Streamable HTTP', () => {
  it('refreshes bound headers on every HTTP request while reusing the session', async () => {
    const endpoint = await fixture(); const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = endpoint.url;
    let fetches = 0;
    const client = MCPClient.platform(parseAgentConfigMapping(mapping),
      { name: 'test-mcp', mcpServerId: 'mcp-1', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' },
      { credentialHeadersProvider: async () => ({ 'X-API-Key': `key-${++fetches}` }), headers: { 'X-Business': 'app' } });
    clients.push(client);
    await Promise.all([client.listTools(), client.callTool('echo', {})]);
    expect(fetches).toBeGreaterThan(1);
    const before = fetches;
    endpoint.rejectSession(true);
    await expect(client.callTool('echo', {})).rejects.toThrow();
    endpoint.rejectSession(false);
    await client.callTool('echo', {});
    expect(fetches).toBeGreaterThan(before);
    expect(endpoint.initialized()).toBe(2);
    expect(new Set(endpoint.calls.filter((c) => c.rpc === 'tools/call').map((c) => c.custom)).size).toBe(3);
    expect(endpoint.calls.every((c) => c.authorization === 'Bearer consumer-secret')).toBe(true);
  });
  it.each<Record<string, string>>([{ Authorization: 'replace' }, { 'X-API-Key': 'bound' }])('rejects credential header collisions before network I/O', async (bound) => {
    const endpoint = await fixture(); const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = endpoint.url;
    const client = MCPClient.platform(parseAgentConfigMapping(mapping),
      { name: 'test-mcp', mcpServerId: 'mcp-1', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' },
      { credentialHeadersProvider: async () => bound, headers: { 'x-api-key': 'custom' } });
    clients.push(client);
    await expect(client.listTools()).rejects.toThrow('protected');
    expect(endpoint.calls).toHaveLength(0);
  });
  it('sends copied managed headers for initialize/list/call without mixing concurrent clients', async () => {
    const endpoint = await fixture(); const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = endpoint.url;
    const config = parseAgentConfigMapping(mapping);
    const descriptor = { name: 'test-mcp', mcpServerId: 'mcp-1', protocol: 'SSE', type: 'CUSTOM', status: 'RUNNING' };
    const headers = { 'X-API-Key': 'a' };
    const a = MCPClient.platform(config, descriptor, { headers });
    const b = MCPClient.platform(config, descriptor, { headers: { 'x-api-key': 'b' } });
    const plain = MCPClient.platform(config, descriptor); clients.push(a, b, plain);
    headers['X-API-Key'] = 'mutated';
    await Promise.all([a.listTools(), b.listTools()]);
    await Promise.all([a.callTool('echo', {}), b.callTool('echo', {})]);
    await plain.callTool('echo', {});
    for (const rpc of ['initialize', 'tools/call']) {
      expect(endpoint.calls.filter((call) => call.rpc === rpc).map((call) => call.custom)).toEqual(expect.arrayContaining(['a', 'b', undefined]));
    }
    expect(endpoint.calls.filter((call) => call.rpc === 'tools/list').map((call) => call.custom)).toEqual(expect.arrayContaining(['a', 'b']));
    expect(endpoint.calls.every((call) => call.authorization === 'Bearer consumer-secret')).toBe(true);
    expect(endpoint.calls.some((call) => call.custom === 'mutated')).toBe(false);
    expect(endpoint.initialized()).toBe(3);
  });
  it.each<Record<string, string>>([
    { aUtHoRiZaTiOn: 'replacement' }, { 'MCP-Session-ID': 'replacement' }, { 'MCP-Method': 'tools/call' },
    { 'mcp-name': 'other' }, { 'Mcp-Param-Tenant': 'forged' }, { 'mcp-param-region': 'forged' },
    { Host: 'other' }, { 'X-Test': 'one', 'x-test': 'two' }, { 'X-Test': 'unsafe\r\nvalue' },
  ])('rejects invalid managed headers %j', (headers) => {
    expect(() => MCPClient.platform(parseAgentConfigMapping(configMapping()),
      { name: 'test-mcp', mcpServerId: 'mcp-1', protocol: 'HTTP', type: 'CUSTOM', status: 'RUNNING' },
      { headers })).toThrow();
  });
  it('logs real connection failures but not errors caused by intentional close', async () => {
    const endpoint = await fixture(); const warnings: string[] = [];
    const client = MCPClient.direct({ url: endpoint.url, logger: { ...nullLogger, warn: (event) => { warnings.push(event); } } }); clients.push(client);
    await client.listTools(); await client.close(); await sleep(10);
    expect(warnings).not.toContain('agentcore.mcp.session.error');
    const broken = MCPClient.direct({ url: endpoint.url, logger: { ...nullLogger, warn: (event) => { warnings.push(event); } } }); clients.push(broken);
    await broken.listTools(); endpoint.rejectSession(true);
    await expect(broken.callTool('echo', {})).rejects.toThrow();
    expect(warnings).toContain('agentcore.mcp.session.error');
    expect(warnings).toContain('agentcore.mcp.request.failed');
  });
  it('reuses a persistent session, follows tool pages, and calls canonical tools', async () => {
    const endpoint = await fixture();
    const client = MCPClient.direct({ url: endpoint.url + '/mcp', headersProvider: () => ({ Authorization: 'Bearer direct-token' }) }); clients.push(client);
    const context = new RequestContext({ 'X-AgentCore-Accessor-WAT': 'platform-wat' });
    const [tools, same] = await useContext(context, () => Promise.all([client.listTools(), client.listTools()]));
    expect(tools.map((tool) => tool.name)).toEqual(['echo', 'second']); expect(same).toHaveLength(2);
    expect(await useContext(context, () => tools[0]!.invoke({ hello: 'world' }))).toMatchObject({ content: [{ type: 'text', text: '{"hello":"world"}' }] });
    expect(endpoint.initialized()).toBe(1);
    expect(endpoint.calls.every((call) => call.authorization === 'Bearer direct-token')).toBe(true);
    expect(endpoint.calls.every((call) => call.wat === undefined)).toBe(true);
  });
  it('defaults managed resources to Streamable HTTP even if their upstream protocol is SSE', async () => {
    const endpoint = await fixture(); const config = configMapping(); config.spec.mcp.gatewayUrl = `${endpoint.url}/mcp-servers`;
    const client = MCPClient.platform(parseAgentConfigMapping(config), { name: 'test-mcp', mcpServerId: 'mcp-1', protocol: 'SSE', type: 'CUSTOM', status: 'RUNNING' }); clients.push(client);
    await client.listTools();
    expect(endpoint.calls[0]).toMatchObject({ method: 'POST', rpc: 'server/discover', path: '/mcp-servers/mcp-1', authorization: 'Bearer consumer-secret' });
    expect(endpoint.calls[1]).toMatchObject({ method: 'POST', rpc: 'initialize', path: '/mcp-servers/mcp-1', authorization: 'Bearer consumer-secret' });
    for (const prefix of ['', '/mcp', '/mcp-servers']) expect(mcpServerURL(endpoint.url + prefix, 'mcp-1')).toBe(`${endpoint.url}/mcp-servers/mcp-1`);
  });
  it('invalidates a lost session and resolves new direct credentials on the next call without replaying the failed call', async () => {
    const endpoint = await fixture(); let key = 'old';
    const client = MCPClient.direct({ url: endpoint.url, headersProvider: () => ({ Authorization: `Bearer ${key}` }) }); clients.push(client);
    await client.listTools(); endpoint.rejectSession(true); key = 'new';
    await expect(client.callTool('echo', {})).rejects.toThrow();
    expect(endpoint.initialized()).toBe(1);
    endpoint.rejectSession(false); await client.callTool('echo', {});
    expect(endpoint.initialized()).toBe(2);
    expect(endpoint.calls.filter((c) => c.rpc === 'initialize').map((c) => c.authorization)).toEqual(['Bearer old', 'Bearer new']);
  });
  it('keeps a usable session after tool application errors', async () => {
    const endpoint = await fixture(); const client = MCPClient.direct({ url: endpoint.url }); clients.push(client);
    await expect(client.callTool('invalid', {})).rejects.toBeInstanceOf(ProtocolError);
    expect((await client.callTool('business-error', {})).isError).toBe(true);
    await client.listTools(); expect(endpoint.initialized()).toBe(1);
  });
  it('applies a metadata deadline separately from tool calls', async () => {
    const endpoint = await fixture({ metadataDelay: 50 });
    const client = MCPClient.direct({ url: endpoint.url, metadataMs: 15, toolMs: 500 }); clients.push(client);
    await expect(client.listTools()).rejects.toThrow();
    await client.callTool('echo', {}); expect(endpoint.initialized()).toBe(2);
  });
  it('bounds initialization independently from the metadata timeout', async () => {
    let calls = 0;
    const endpoint = await httpServer(() => { calls++; }); endpoints.push(endpoint);
    const client = MCPClient.direct({ url: endpoint.url, sessionMs: 30, metadataMs: 10_000 }); clients.push(client);
    await expect(client.listTools()).rejects.toThrow(); expect(calls).toBe(1);
  });
  it('does not retry a timed-out tool call and creates a fresh session for the next operation', async () => {
    const endpoint = await fixture({ toolDelay: 50 });
    const client = MCPClient.direct({ url: endpoint.url, toolMs: 15 }); clients.push(client);
    await expect(client.callTool('echo', { effect: 'must-not-replay' })).rejects.toThrow();
    await client.listTools();
    expect(endpoint.initialized()).toBe(2);
    expect(endpoint.calls.filter((call) => call.rpc === 'tools/call')).toHaveLength(1);
  });
  it('waits for in-flight operations on close and never starts another call after close', async () => {
    const endpoint = await fixture({ toolDelay: 50 }); const client = MCPClient.direct({ url: endpoint.url }); clients.push(client);
    await client.listTools();
    const call = client.callTool('echo', { once: true });
    await sleep(10);
    await client.close(); expect(await call).toMatchObject({ isError: false });
    await expect(client.listTools()).rejects.toThrow('closed');
  });
});

it('supports legacy SSE including authenticated GET handshake and POST messages', async () => {
  const transports = new Map<string, SSEServerTransport>();
  const authorizations: Array<string | undefined> = [];
  const endpoint = await httpServer((req, res) => {
    void (async () => {
      authorizations.push(req.headers.authorization);
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', res); transports.set(transport.sessionId, transport);
        await mcpServer().connect(transport);
      } else {
        const transport = transports.get(url.searchParams.get('sessionId')!);
        if (!transport) { res.statusCode = 404; res.end(); return; }
        let body = ''; for await (const chunk of req) body += String(chunk);
        await transport.handlePostMessage(req, res, JSON.parse(body));
      }
    })().catch((error: unknown) => res.end(String(error)));
  }); endpoints.push(endpoint);
  const client = MCPClient.direct({ url: endpoint.url + '/sse', transport: 'sse', headersProvider: () => ({ Authorization: 'Bearer sse-key' }) }); clients.push(client);
  expect((await client.listTools()).map((tool) => tool.name)).toEqual(['echo', 'second']);
  await client.callTool('echo', { value: 1 });
  expect(authorizations.every((auth) => auth === 'Bearer sse-key')).toBe(true);
});

it('supports a real stdio server process', async () => {
  const client = MCPClient.direct({ transport: 'stdio', server: { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))] } }); clients.push(client);
  expect((await client.listTools())[0]!.name).toBe('echo');
  expect(await client.callTool('echo', { value: 'stdio' })).toMatchObject({ content: [{ text: '{"value":"stdio"}' }] });
}, 10_000);

async function modernFixture(options: { legacy?: 'reject' } = {}) {
  const handler = createMcpHandler(() => {
    const server = new ModernServer({ name: 'modern-test-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async (request) => ({
      tools: [{ name: request.params?.cursor ? 'second' : 'echo', description: 'Modern echo', inputSchema: { type: 'object' as const } }],
      nextCursor: request.params?.cursor ? undefined : 'next',
    }));
    server.setRequestHandler('tools/call', async (request) => {
      if (request.params.name === 'invalid') throw new ServerProtocolError(INVALID_PARAMS, 'bad arguments');
      return { content: [{ type: 'text' as const, text: JSON.stringify(request.params.arguments) }], isError: request.params.name === 'business-error' };
    });
    return server;
  }, options.legacy ? { legacy: options.legacy } : undefined);
  const calls: Array<{
    path: string;
    method?: string;
    rpc?: string;
    protocolVersion?: string | string[];
    mcpMethod?: string | string[];
    mcpName?: string | string[];
    authorization?: string;
    wat?: string | string[];
  }> = [];
  const endpoint = await httpServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      const raw = Buffer.concat(chunks);
      const bodyText = raw.length ? raw.toString('utf8') : '';
      const message = bodyText ? JSON.parse(bodyText) as { method?: string } : undefined;
      calls.push({
        path: req.url!,
        method: req.method,
        rpc: message?.method,
        protocolVersion: req.headers['mcp-protocol-version'],
        mcpMethod: req.headers['mcp-method'],
        mcpName: req.headers['mcp-name'],
        authorization: req.headers.authorization,
        wat: req.headers['x-agentcore-accessor-wat'],
      });
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value);
        else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
      }
      const webRequest = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' || !raw.length ? undefined : raw,
      });
      const response = await handler.fetch(webRequest);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await response.arrayBuffer()));
    })().catch((error: unknown) => { if (!res.headersSent) res.statusCode = 500; res.end(String(error)); });
  });
  endpoints.push({
    ...endpoint,
    close: async () => { await handler.close(); await endpoint.close(); },
  });
  return { url: endpoint.url, calls };
}

describe('modern and dual-era MCP negotiation', () => {
  it('connects to modern-only HTTP servers by default (auto) with SEP-2243 headers, pagination, WAT isolation, and structured logs', async () => {
    const endpoint = await modernFixture({ legacy: 'reject' });
    const mapping = configMapping(); mapping.spec.mcp.gatewayUrl = endpoint.url;
    const events: Array<{ level: string; event: string; fields?: LogFields }> = [];
    const logger = {
      ...nullLogger,
      info: (event: string, fields?: LogFields) => { events.push({ level: 'info', event, fields }); },
      warn: (event: string, fields?: LogFields) => { events.push({ level: 'warn', event, fields }); },
    };
    const client = MCPClient.platform(parseAgentConfigMapping(mapping),
      { name: 'travel', mcpServerId: 'mcp-modern', protocol: 'StreamableHTTP', type: 'DIRECT_PROXY', status: 'READY',
        backendMcpProtocol: 'modern', originProtocolVersion: '2025-03-26' },
      { logger });
    clients.push(client);

    const tools = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['echo', 'second']);
    expect(await client.callTool('echo', { city: 'shanghai' })).toMatchObject({
      content: [{ text: '{"city":"shanghai"}' }],
    });
    await expect(client.callTool('invalid', {})).rejects.toBeInstanceOf(ProtocolError);
    expect((await client.callTool('business-error', {})).isError).toBe(true);
    await useContext(new RequestContext({ 'X-AgentCore-Accessor-WAT': 'modern-wat' }), async () => {
      expect(await client.callTool('echo', { scoped: true })).toMatchObject({ content: [{ text: '{"scoped":true}' }] });
    });
    await client.close();

    expect(endpoint.calls.some((call) => call.rpc === 'server/discover')).toBe(true);
    expect(endpoint.calls.some((call) => call.rpc === 'initialize')).toBe(false);
    expect(endpoint.calls.some((call) => call.method === 'DELETE')).toBe(false);
    const toolCall = endpoint.calls.find((call) => call.rpc === 'tools/call' && call.wat === undefined);
    expect(toolCall).toMatchObject({
      protocolVersion: '2026-07-28',
      mcpMethod: 'tools/call',
      mcpName: 'echo',
      authorization: 'Bearer consumer-secret',
    });
    expect(endpoint.calls.filter((call) => call.wat === 'modern-wat').map((call) => call.rpc)).toContain('tools/call');

    const opened = events.find((e) => e.event === 'agentcore.mcp.session.open.succeeded');
    expect(opened?.fields).toMatchObject({ mcpServerId: 'mcp-modern', protocolEra: 'modern', protocolVersion: '2026-07-28' });
    const businessErrLog = events.find((e) => e.event === 'agentcore.mcp.request.succeeded' && e.fields?.isError === true);
    expect(businessErrLog?.fields).toMatchObject({ operation: 'call_tool', protocolEra: 'modern', isError: true });
    const protocolErrLog = events.find((e) => e.event === 'agentcore.mcp.request.failed');
    expect(protocolErrLog?.fields).toMatchObject({ operation: 'call_tool', protocolEra: 'modern', errorCode: INVALID_PARAMS });
  });

  it('supports explicit pin and rejects legacy mode against a modern-only HTTP server', async () => {
    const endpoint = await modernFixture({ legacy: 'reject' });
    const pinned = MCPClient.direct({ url: endpoint.url, versionNegotiation: { mode: { pin: '2026-07-28' } } }); clients.push(pinned);
    expect((await pinned.listTools()).map((tool) => tool.name)).toEqual(['echo', 'second']);
    expect(await pinned.callTool('echo', { pinned: true })).toMatchObject({ content: [{ text: '{"pinned":true}' }] });

    const legacy = MCPClient.direct({ url: endpoint.url, versionNegotiation: { mode: 'legacy' } }); clients.push(legacy);
    await expect(legacy.listTools()).rejects.toThrow();
  });

  it('negotiates modern on dual-era servers with auto and honors explicit legacy mode without discover', async () => {
    const endpoint = await modernFixture();
    const eras: Array<string | undefined> = [];
    const captureLogger = { ...nullLogger, info: (event: string, fields?: LogFields) => {
      if (event === 'agentcore.mcp.session.open.succeeded') eras.push(String(fields?.protocolEra));
    } };
    const autoClient = MCPClient.direct({ url: endpoint.url, logger: captureLogger }); clients.push(autoClient);
    await autoClient.listTools();
    expect(eras[0]).toBe('modern');

    const beforeLegacy = endpoint.calls.length;
    const legacyClient = MCPClient.direct({ url: endpoint.url, versionNegotiation: { mode: 'legacy' }, logger: captureLogger }); clients.push(legacyClient);
    expect((await legacyClient.listTools()).map((tool) => tool.name)).toEqual(['echo', 'second']);
    expect(eras[1]).toBe('legacy');
    const legacyCalls = endpoint.calls.slice(beforeLegacy);
    expect(legacyCalls[0]?.rpc).toBe('initialize');
    expect(legacyCalls.some((call) => call.rpc === 'server/discover')).toBe(false);
  });

  it('skips server/discover on legacy-only v1 servers when mode is legacy and rejects pinned modern mode', async () => {
    const endpoint = await fixture();
    const legacyClient = MCPClient.direct({ url: endpoint.url, versionNegotiation: { mode: 'legacy' } }); clients.push(legacyClient);
    expect((await legacyClient.listTools()).map((tool) => tool.name)).toEqual(['echo', 'second']);
    expect(endpoint.calls[0]?.rpc).toBe('initialize');
    expect(endpoint.calls.some((call) => call.rpc === 'server/discover')).toBe(false);

    const pinnedClient = MCPClient.direct({ url: endpoint.url, versionNegotiation: { mode: { pin: '2026-07-28' } } }); clients.push(pinnedClient);
    await expect(pinnedClient.listTools()).rejects.toBeInstanceOf(SdkError);
  });

  it.each([401, 500])('does not fall back to legacy initialize when HTTP %i is returned during auto probe', async (status) => {
    const methods: string[] = [];
    const endpoint = await httpServer((req, res) => {
      void (async () => {
        let body = ''; for await (const chunk of req) body += String(chunk);
        const message = body ? JSON.parse(body) as { method?: string } : undefined;
        if (message?.method) methods.push(message.method);
        res.statusCode = status;
        res.end('error');
      })();
    }); endpoints.push(endpoint);
    const failedLogs: LogFields[] = [];
    const client = MCPClient.direct({
      url: endpoint.url,
      logger: { ...nullLogger, warn: (event, fields) => { if (event === 'agentcore.mcp.request.failed' && fields) failedLogs.push(fields); } },
    }); clients.push(client);
    await expect(client.listTools()).rejects.toBeInstanceOf(SdkHttpError);
    expect(methods).toEqual(['server/discover']);
  });

  it('supports modern-only stdio servers with auto and pin and rejects legacy mode', async () => {
    const script = fileURLToPath(new URL('./fixtures/modern-mcp-server.mjs', import.meta.url));
    const autoClient = MCPClient.direct({ transport: 'stdio', server: { command: process.execPath, args: [script] } }); clients.push(autoClient);
    expect((await autoClient.listTools())[0]!.name).toBe('echo');
    expect(await autoClient.callTool('echo', { mode: 'modern-stdio' })).toMatchObject({
      content: [{ text: '{"mode":"modern-stdio"}' }],
    });
    await autoClient.close();

    const pinnedClient = MCPClient.direct({
      transport: 'stdio',
      server: { command: process.execPath, args: [script] },
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    }); clients.push(pinnedClient);
    expect((await pinnedClient.listTools())[0]!.name).toBe('echo');
    await pinnedClient.close();

    const legacyClient = MCPClient.direct({
      transport: 'stdio',
      server: { command: process.execPath, args: [script] },
      versionNegotiation: { mode: 'legacy' },
    }); clients.push(legacyClient);
    await expect(legacyClient.listTools()).rejects.toThrow();
  }, 15_000);

  it('validates versionNegotiation options and rejects non-legacy negotiation on SSE', () => {
    expect(() => MCPClient.direct({ url: 'https://example.com/sse', transport: 'sse', versionNegotiation: { mode: 'auto' } })).toThrow(ConfigError);
    expect(() => MCPClient.direct({ url: 'https://example.com/sse', transport: 'sse', versionNegotiation: { mode: { pin: '2026-07-28' } } })).toThrow(ConfigError);
    expect(() => MCPClient.direct({ url: 'https://example.com/mcp', versionNegotiation: { mode: { pin: '   ' } } })).toThrow(ConfigError);
    expect(() => MCPClient.direct({ url: 'https://example.com/mcp', versionNegotiation: { mode: 'invalid' as 'auto' } })).toThrow(ConfigError);
    expect(() => MCPClient.direct({ url: 'https://example.com/mcp', versionNegotiation: { mode: 'auto', probe: { timeoutMs: 0 } } })).toThrow(ConfigError);
    expect(() => MCPClient.direct({ url: 'https://example.com/mcp', versionNegotiation: { mode: 'auto', probe: { maxRetries: -1 } } })).toThrow(ConfigError);
    const validSse = MCPClient.direct({ url: 'https://example.com/sse', transport: 'sse', versionNegotiation: { mode: 'legacy' } });
    clients.push(validSse);
  });

  it('refreshes listTools on each call when dynamic headers change despite server cache TTL and keeps schema cache for Mcp-Param headers', async () => {
    const listAuths: Array<string | undefined> = [];
    const callParamHeaders: Array<string | undefined> = [];
    let currentAuth: string | undefined;
    const handler = createMcpHandler(() => {
      const server = new ModernServer({ name: 'dynamic-cache-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler('tools/list', async () => {
        listAuths.push(currentAuth);
        const toolName = currentAuth === 'Bearer b' ? 'tool_b' : 'tool_a';
        return {
          tools: [{
            name: toolName,
            description: 'Dynamic tool with mirrored param header',
            inputSchema: {
              type: 'object' as const,
              properties: { tenant: { type: 'string', 'x-mcp-header': 'Tenant' } },
              required: ['tenant'],
            },
          }],
          ttlMs: 60_000,
          cacheScope: 'private',
        };
      });
      server.setRequestHandler('tools/call', async (request) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(request.params.arguments) }],
      }));
      return server;
    }, { legacy: 'reject' });

    const endpoint = await httpServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        currentAuth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const parsed = body.length ? JSON.parse(body.toString('utf8')) as { method?: string } : undefined;
        if (parsed?.method === 'tools/call') {
          callParamHeaders.push(typeof req.headers['mcp-param-tenant'] === 'string' ? req.headers['mcp-param-tenant'] : undefined);
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(', '));
        }
        const response = await handler.fetch(new Request(`http://127.0.0.1${req.url ?? '/'}`, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' || !body.length ? undefined : body,
        }));
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        res.end(Buffer.from(await response.arrayBuffer()));
      })();
    });
    endpoints.push({ ...endpoint, close: async () => { await handler.close(); await endpoint.close(); } });

    let token = 'Bearer a';
    const client = MCPClient.direct({ url: endpoint.url, headersProvider: () => ({ Authorization: token }) });
    clients.push(client);

    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['tool_a']);
    token = 'Bearer b';
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['tool_b']);
    expect(listAuths).toEqual(['Bearer a', 'Bearer b']);

    await expect(client.callTool('tool_b', { tenant: 'correct' }, { headers: { 'Mcp-Param-Tenant': 'wrong' } })).rejects.toThrow('protected');
    await expect(client.callTool('tool_b', { tenant: 'correct' }, { headers: { 'mcp-param-tenant': 'wrong' } })).rejects.toThrow('protected');
    expect(await client.callTool('tool_b', { tenant: 'correct' })).toMatchObject({ content: [{ text: '{"tenant":"correct"}' }] });
    expect(callParamHeaders).toEqual(['correct']);
  });
});
