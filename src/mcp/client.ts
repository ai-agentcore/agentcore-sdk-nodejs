import {
  Client,
  ProtocolError,
  SdkError,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type Transport,
  type VersionNegotiationOptions,
} from '@modelcontextprotocol/client';
import { StdioClientTransport, type StdioServerParameters } from '@modelcontextprotocol/client/stdio';
import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
import { ConfigError } from '../errors';
import { nullLogger, type Logger } from '../logging';
import type { MCPDescriptor } from '../controlplane/client';
import type { AgentConfig } from '../runtime/config';
import type { HeadersProvider } from '../model/client';
import { Tool, type ToolArguments } from '../integrations/common';
import { mergeMCPHeaders } from './headers';
import { currentContext } from '../runtime/context';

export interface MCPTimeouts { sessionMs?: number; metadataMs?: number; toolMs?: number; }
export interface ManagedMCPOptions extends MCPTimeouts {
  headers?: Readonly<Record<string, string>>;
  credentialName?: string;
  versionNegotiation?: VersionNegotiationOptions;
}
export type DirectMCPOptions = ({ url: string; transport?: 'streamable-http' | 'sse'; headersProvider?: HeadersProvider } |
  { transport: 'stdio'; server: StdioServerParameters }) & MCPTimeouts & {
    logger?: Logger;
    versionNegotiation?: VersionNegotiationOptions;
  };
export interface MCPCallOptions { signal?: AbortSignal; headers?: Readonly<Record<string, string>>; }
const callHeaders = new AsyncLocalStorage<Readonly<Record<string, string>>>();
interface Session {
  client: Client;
  transport: Transport;
  abort: AbortController;
  invalid: boolean;
  active: Set<Promise<unknown>>;
  closing?: Promise<void>;
}

export function normalizeVersionNegotiation(
  options: VersionNegotiationOptions | undefined,
  transport: 'streamable-http' | 'sse' | 'stdio' = 'streamable-http',
): VersionNegotiationOptions {
  if (options === undefined) return { mode: transport === 'sse' ? 'legacy' : 'auto' };
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new ConfigError('MCP versionNegotiation must be an object');
  }
  const mode = options.mode ?? (transport === 'sse' ? 'legacy' : 'auto');
  let normalizedMode: VersionNegotiationOptions['mode'];
  if (mode === 'auto' || mode === 'legacy') {
    normalizedMode = mode;
  } else if (mode && typeof mode === 'object' && !Array.isArray(mode) && typeof mode.pin === 'string') {
    const pin = mode.pin.trim();
    if (!pin) throw new ConfigError('MCP versionNegotiation.mode.pin must not be empty');
    normalizedMode = { pin };
  } else {
    throw new ConfigError('MCP versionNegotiation.mode must be "auto", "legacy", or { pin: string }');
  }
  if (transport === 'sse' && normalizedMode !== 'legacy') {
    throw new ConfigError('SSE MCP transport only supports legacy protocol negotiation');
  }
  if (options.probe === undefined) return { mode: normalizedMode };
  if (!options.probe || typeof options.probe !== 'object' || Array.isArray(options.probe)) {
    throw new ConfigError('MCP versionNegotiation.probe must be an object');
  }
  const { timeoutMs, maxRetries } = options.probe;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new ConfigError('MCP versionNegotiation.probe.timeoutMs must be positive');
  }
  if (maxRetries !== undefined && (!Number.isInteger(maxRetries) || maxRetries < 0)) {
    throw new ConfigError('MCP versionNegotiation.probe.maxRetries must be a non-negative integer');
  }
  const probe = {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
  };
  return Object.keys(probe).length ? { mode: normalizedMode, probe } : { mode: normalizedMode };
}

function negotiationModeLabel(options: VersionNegotiationOptions): string {
  if (options.mode === 'auto' || options.mode === 'legacy') return options.mode;
  if (options.mode && typeof options.mode === 'object') return `pin:${options.mode.pin}`;
  return 'legacy';
}

export function mcpServerURL(gatewayURL: string, id: string): string {
  const gateway = gatewayURL.replace(/\/+$/, '').replace(/\/(?:mcp|mcp-servers)$/, '');
  return `${gateway}/mcp-servers/${encodeURIComponent(id)}`;
}

export class MCPClient {
  readonly descriptor?: MCPDescriptor;
  private readonly logger: Logger;
  private state?: Session;
  private readonly requestClients = new WeakMap<NonNullable<ReturnType<typeof currentContext>>, MCPClient>();
  private readonly scopedClients = new Set<MCPClient>();
  private opening?: Promise<Session>;
  private closed = false;
  private closing?: Promise<void>;
  private readonly timeouts: Required<MCPTimeouts>;
  private readonly versionNegotiation: VersionNegotiationOptions;

  private constructor(private readonly options: DirectMCPOptions, descriptor?: MCPDescriptor) {
    this.descriptor = descriptor;
    this.logger = options.logger ?? nullLogger;
    this.timeouts = { sessionMs: options.sessionMs ?? 30_000, metadataMs: options.metadataMs ?? 60_000, toolMs: options.toolMs ?? 600_000 };
    if (Object.values(this.timeouts).some((timeout) => !Number.isFinite(timeout) || timeout <= 0)) throw new ConfigError('MCP operation timeouts must be positive');
    if (options.transport !== 'stdio') {
      let url: URL;
      try { url = new URL(options.url); } catch { throw new ConfigError('Direct MCP URL must be HTTP(S)'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw new ConfigError('Direct MCP URL must be HTTP(S)');
      if (options.transport !== undefined && !['streamable-http', 'sse'].includes(options.transport)) throw new ConfigError('MCP transport must be streamable-http, sse, or stdio');
    }
    const transport = options.transport ?? 'streamable-http';
    this.versionNegotiation = normalizeVersionNegotiation(options.versionNegotiation, transport);
    this.logger.info('agentcore.mcp.client.created', {
      mode: descriptor ? 'managed' : 'direct',
      transport,
      url: this.safeURL,
      ...(descriptor ? { mcpServerId: descriptor.mcpServerId } : {}),
      negotiationMode: negotiationModeLabel(this.versionNegotiation),
    });
  }
  static platform(config: AgentConfig, descriptor: MCPDescriptor, options: Omit<ManagedMCPOptions, 'credentialName'> & {
    logger?: Logger; credentialHeadersProvider?: () => Promise<Record<string, string>>;
  } = {}): MCPClient {
    const { headers: custom, credentialHeadersProvider, ...connectionOptions } = options;
    if (Object.keys(config.gatewayHeaders).some((name) => name.toLowerCase().startsWith('x-agentcore-accessor-')))
      throw new ConfigError('MCP accessor headers must come from the request context');
    const customHeaders = mergeMCPHeaders({}, custom);
    const headers = mergeMCPHeaders(config.gatewayHeaders, custom);
    return new MCPClient({ ...connectionOptions, url: mcpServerURL(config.mcpGatewayUrl, descriptor.mcpServerId), transport: 'streamable-http', headersProvider: async () => {
      if (!credentialHeadersProvider) return headers;
      const bound = mergeMCPHeaders(config.gatewayHeaders, await credentialHeadersProvider());
      return mergeMCPHeaders(bound, customHeaders);
    } }, descriptor);
  }
  static direct(options: DirectMCPOptions): MCPClient { return new MCPClient(options); }

  async listTools(options: MCPCallOptions = {}): Promise<Tool[]> {
    return this.withSession('list_tools', async (session) => {
      const deadline = AbortSignal.timeout(this.timeouts.metadataMs);
      const requestSignal = currentContext(false)?.signal;
      const signal = AbortSignal.any([deadline, ...(options.signal ? [options.signal] : []), ...(requestSignal ? [requestSignal] : [])]);
      const result = await session.client.listTools(undefined, { signal, timeout: this.timeouts.metadataMs, cacheMode: 'refresh' });
      return result.tools.map((definition) => new Tool({ name: definition.name, description: definition.description ?? '', parameters: definition.inputSchema,
        invoke: (arguments_) => this.callTool(definition.name, arguments_),
      }));
    }, options.headers);
  }
  async tools(options: MCPCallOptions = {}): Promise<Tool[]> { return this.listTools(options); }
  async callTool(name: string, arguments_: ToolArguments, options: MCPCallOptions = {}): Promise<CallToolResult> {
    const requestSignal = currentContext(false)?.signal;
    const signal = options.signal && requestSignal ? AbortSignal.any([options.signal, requestSignal]) : options.signal ?? requestSignal;
    return this.withSession('call_tool', (session) => session.client.callTool({ name, arguments: arguments_ },
      { timeout: this.timeouts.toolMs, signal }), options.headers);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      await Promise.all([...this.scopedClients].map((client) => client.close()));
      if (this.opening && this.state) this.state.abort.abort();
      await this.opening?.catch(() => undefined);
      if (this.state) await this.retire(this.state);
    })();
    return this.closing;
  }
  [inspect.custom](): string { return `MCPClient(url=${this.safeURL}, <redacted>)`; }
  toJSON(): string { return this[inspect.custom](); }

  private get safeURL(): string {
    if (this.options.transport === 'stdio') return 'stdio';
    const url = new URL(this.options.url); return `${url.origin}${url.pathname}`;
  }
  private async acquire(): Promise<Session> {
    for (;;) {
      if (this.closed) throw new Error('MCP client is closed');
      if (this.opening) return this.opening;
      if (this.state?.invalid) { await this.retire(this.state); continue; }
      if (this.state) return this.state;
      const request = this.open(); this.opening = request;
      try { return await request; } finally { this.opening = undefined; }
    }
  }
  private async open(): Promise<Session> {
    const client = new Client({ name: 'agentcore-sdk', version: '0.1.0' }, { versionNegotiation: this.versionNegotiation });
    const abort = new AbortController();
    let transport: Transport;
    if (this.options.transport === 'stdio') transport = new StdioClientTransport(this.options.server);
    else {
      const options = this.options;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const resolved = mergeMCPHeaders(await options.headersProvider?.() ?? {}, callHeaders.getStore());
        const headers = new Headers(init?.headers);
        for (const [name, value] of Object.entries(resolved)) headers.set(name, value);
        return globalThis.fetch(input, { ...init, headers, redirect: 'manual', signal: AbortSignal.any([abort.signal, ...(init?.signal ? [init.signal] : []), ...(init?.method === 'DELETE' ? [AbortSignal.timeout(this.timeouts.sessionMs)] : [])]) });
      };
      transport = this.options.transport === 'sse'
        ? new SSEClientTransport(new URL(this.options.url), { fetch })
        : new StreamableHTTPClientTransport(new URL(this.options.url), { fetch });
    }
    const session: Session = { client, transport, abort, invalid: false, active: new Set() };
    this.state = session;
    const timer = setTimeout(() => abort.abort(new Error('MCP session open timed out')), this.timeouts.sessionMs);
    const startedAt = Date.now();
    client.onclose = () => { session.invalid = true; };
    client.onerror = (error) => {
      if (this.closed || session.closing) return;
      session.invalid = true;
      this.logger.warn('agentcore.mcp.session.error', {
        url: this.safeURL,
        ...(this.descriptor ? { mcpServerId: this.descriptor.mcpServerId } : {}),
        errorType: error.name,
      });
    };
    this.logger.info('agentcore.mcp.session.open.started', {
      url: this.safeURL,
      ...(this.descriptor ? { mcpServerId: this.descriptor.mcpServerId } : {}),
      negotiationMode: negotiationModeLabel(this.versionNegotiation),
      timeoutMs: this.timeouts.sessionMs,
    });
    try {
      await client.connect(transport, { signal: abort.signal, timeout: this.timeouts.sessionMs });
      abort.signal.throwIfAborted();
      if (this.closed) throw new Error('MCP client is closed');
      const protocolEra = client.getProtocolEra();
      const protocolVersion = client.getNegotiatedProtocolVersion();
      this.logger.info('agentcore.mcp.session.open.succeeded', {
        url: this.safeURL,
        ...(this.descriptor ? { mcpServerId: this.descriptor.mcpServerId } : {}),
        ...(protocolEra ? { protocolEra } : {}),
        ...(protocolVersion ? { protocolVersion } : {}),
        elapsedMs: Date.now() - startedAt,
      });
      return session;
    } catch (error) { await this.retire(session); throw error; }
    finally { clearTimeout(timer); }
  }

  private async withSession<T>(operation: string, call: (session: Session) => Promise<T>, headers?: Readonly<Record<string, string>>): Promise<T> {
    if (headers !== undefined) return callHeaders.run(mergeMCPHeaders({}, headers), () => this.withSession(operation, call));
    if (this.closed) throw new Error('MCP client is closed');
    const context = currentContext(false);
    const wat = context?.headers['x-agentcore-accessor-wat'];
    if (this.descriptor && wat && context && this.options.transport !== 'stdio') {
      let scoped = this.requestClients.get(context);
      if (!scoped) {
        const options = this.options;
        scoped = MCPClient.direct({ ...options, versionNegotiation: this.versionNegotiation, headersProvider: async () => ({
          ...await options.headersProvider?.(), 'x-agentcore-accessor-wat': wat,
        }) });
        this.requestClients.set(context, scoped);
        this.scopedClients.add(scoped);
        const child = scoped;
        context.onClose(async () => {
          try { await child.close(); } finally { this.scopedClients.delete(child); }
        });
      }
      return scoped.withSession(operation, call);
    }
    const session = await this.acquire();
    if (this.closed) throw new Error('MCP client is closed');
    const request = call(session); session.active.add(request);
    const startedAt = Date.now();
    const protocolEra = session.client.getProtocolEra();
    const baseFields = {
      operation,
      url: this.safeURL,
      ...(this.descriptor ? { mcpServerId: this.descriptor.mcpServerId } : {}),
      ...(protocolEra ? { protocolEra } : {}),
    };
    this.logger.info('agentcore.mcp.request.started', baseFields);
    try {
      const result = await request;
      const isError = operation === 'call_tool' && Boolean((result as Partial<CallToolResult> | undefined)?.isError);
      this.logger.info('agentcore.mcp.request.succeeded', {
        ...baseFields,
        ...(isError ? { isError: true } : {}),
        elapsedMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      if (!(error instanceof ProtocolError)) session.invalid = true;
      this.logger.warn('agentcore.mcp.request.failed', {
        ...baseFields,
        errorType: error instanceof Error ? error.name : 'unknown',
        ...(error instanceof ProtocolError || error instanceof SdkError ? { errorCode: error.code } : {}),
        ...(error instanceof SdkHttpError ? { httpStatus: error.status } : {}),
        elapsedMs: Date.now() - startedAt,
      });
      throw error;
    } finally { session.active.delete(request); }
  }
  private retire(session: Session): Promise<void> {
    if (session.closing) return session.closing;
    session.invalid = true;
    session.closing = (async () => {
      await Promise.allSettled([...session.active]);
      try {
        if (session.transport instanceof StreamableHTTPClientTransport && session.transport.sessionId)
          await session.transport.terminateSession();
      } catch { /* Closing the transport below still revokes the local Session. */ }
      session.abort.abort();
      try { await session.client.close(); }
      catch (error) { this.logger.warn('agentcore.mcp.session.close.failed', { errorType: error instanceof Error ? error.name : 'unknown', url: this.safeURL }); }
      if (this.state === session) this.state = undefined;
    })();
    return session.closing;
  }
}
