import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
import { CollaborationContextError, CollaborationContextRequiredError, CollaborationTaskUnauthorizedError } from './errors';

export type TaskScope = 'team' | 'workspace';

export class CollaborationTurnContext {
  constructor(readonly sessionId: string | undefined, readonly teamId: string | undefined,
    readonly roomId: string, readonly eventId: string, readonly roomKind: 'dm' | 'group' | 'task',
    readonly taskScope?: TaskScope) {
    // A v1 Task Room without a scope is a legacy Team room. Missing Team data never grants Workspace access.
    if (roomKind === 'task') {
      this.taskScope = taskScope === undefined ? 'team' : taskScope;
      if ((this.taskScope === 'team' && !teamId?.trim()) || (this.taskScope === 'workspace' && teamId != null)) {
        throw new CollaborationContextError('collaboration context taskScope and teamId are inconsistent');
      }
    } else if (taskScope !== undefined) {
      throw new CollaborationContextError('collaboration context taskScope requires a Task Room');
    }
    Object.freeze(this);
  }
  [inspect.custom](): string { return 'CollaborationTurnContext(<redacted>)'; }
  toJSON(): string { return this[inspect.custom](); }
}

// The server and addon can load different ESM/CJS entry points in the same process.
// Share the storage, never a particular request or a reader's capabilities.
const storageKey = Symbol.for('alibabacloud-agentcore-sdk.collaboration.context.v1');
type ContextStorage = AsyncLocalStorage<CollaborationTurnContext | undefined>;
const registry = globalThis as typeof globalThis & { [storageKey]?: ContextStorage };
const context = registry[storageKey] ??= new AsyncLocalStorage<CollaborationTurnContext | undefined>();

export interface CollaborationContextReadOptions {
  /** Set only when the caller enforces Workspace isolation without a Team fallback. */
  readonly supportsWorkspaceTasks: boolean;
}
export function currentCollaborationContext(required?: true, options?: CollaborationContextReadOptions): CollaborationTurnContext;
export function currentCollaborationContext(required: false, options?: CollaborationContextReadOptions): CollaborationTurnContext | undefined;
export function currentCollaborationContext(required = true, options?: CollaborationContextReadOptions): CollaborationTurnContext | undefined {
  const value = context.getStore();
  if (!value && required) throw new CollaborationContextRequiredError('No collaboration request context is active.');
  // Legacy tools can expose teams even without a context. An optional read must also fail closed.
  if (value?.taskScope === 'workspace' && options?.supportsWorkspaceTasks !== true) {
    throw new CollaborationTaskUnauthorizedError('Workspace Tasks require a Workspace-aware reader. Upgrade the collaboration package.');
  }
  return value;
}
export function useCollaborationContext<T>(value: CollaborationTurnContext | undefined, callback: () => T): T { return context.run(value, callback); }
export function bindCollaborationContext<T>(headers: Readonly<Record<string, string>>, callback: () => T): T {
  return useCollaborationContext(parseCollaborationContext(headers), callback);
}
export function parseCollaborationContext(headers: Readonly<Record<string, string>>): CollaborationTurnContext | undefined {
  const normalized = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const encoded = normalized['x-agentcore-collaboration-context'];
  if (encoded === undefined) return;
  let data: Record<string, unknown>;
  try {
    if (!encoded || encoded.length > 8192 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded) || encoded.replace(/=+$/, '').length % 4 === 1) throw new Error('base64');
    data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.from(encoded, 'base64url')));
    if (!data || Array.isArray(data) || data.version !== 1) throw new Error('schema');
  } catch { throw new CollaborationContextError('collaboration context header is invalid'); }
  const field = (name: string, required = true): string | undefined => {
    const value = data[name];
    if (value == null && !required) return;
    if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw new CollaborationContextError(`collaboration context ${name} is invalid`);
    return value.trim();
  };
  const kind = field('roomKind');
  if (kind !== 'dm' && kind !== 'group' && kind !== 'task') throw new CollaborationContextError('collaboration context roomKind is invalid');
  const scope = data.taskScope;
  if (scope !== undefined && scope !== 'team' && scope !== 'workspace') throw new CollaborationContextError('collaboration context taskScope is invalid');
  return new CollaborationTurnContext(normalized['x-agentcore-session-id']?.trim() || undefined,
    field('teamId', false), field('roomId')!, field('eventId')!, kind, scope);
}
