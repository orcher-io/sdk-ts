/**
 * The Orcher client: connects to the server, starts workflows, and hands out
 * workflow handles and actor references.
 *
 * @module @orcher/sdk
 */

import { DEFAULT_STREAM, StreamReader, type StreamReadOptions } from '../stream';
import { randomUUID } from 'crypto';
import { ClientError, wrapError } from '../core/errors';
import { tlsForUrl } from '../core/tls';
import { apiKeyOr, namespaceOr, serverUrlOr } from '../environment';
import { PayloadEncryption, checkedCompression } from '../core/payload-options';
import { actorOperationFailure, wrapWorkflowError } from '../errors/from-native';
import { durationToMillis, optionalDurationToMillis } from '../workflow/types';
import { getNativeModule } from '../core/native';
import { forwardCoreLogs } from '../core/core-logs';
import type {
  ClientConfig,
  NativeClientHandle,
  Disposable,
  ListWorkflowsOptions,
  SearchWorkflowsOptions,
  WorkflowListPage,
} from '../core/types';
import type { Type } from '../di/types';
import { getActorName } from '../di/decorators/actor';
import { createActorProxy } from './actor-ref';
import type { ActorRef } from './actor-ref';

import type {
  CreateNamespaceOptions,
  Namespace,
  UpdateNamespaceOptions,
  WorkflowStartOptions,
  WorkflowHandleOptions,
} from './types';
import { WorkflowIdReusePolicy } from './types';
import { WorkflowHandle } from './workflow-handle';
import * as protocol from './protocol';
import { IdReusePolicy, ListOrder } from '../core/generated/client';
import type { StartWorkflow } from '../core/generated/client';
import { parseJson } from '../core/json-text';

/**
 * Start options that are declared on {@link WorkflowStartOptions} but do not
 * reach the server.
 *
 * `memo` and `searchAttributes` have wire fields (`annotations` and `labels`)
 * that the SDK does not populate. Setting either is rejected, because silently
 * dropping a caller's metadata is worse than refusing it.
 */
const UNSUPPORTED_START_OPTIONS: ReadonlyArray<keyof WorkflowStartOptions> = [
  'memo',
  'searchAttributes',
];

const REUSE_POLICIES: ReadonlyArray<string> = Object.values(WorkflowIdReusePolicy);

function rejectUnsupportedStartOptions(options: WorkflowStartOptions): void {
  for (const key of UNSUPPORTED_START_OPTIONS) {
    if (options[key] !== undefined) {
      throw new ClientError(
        `The '${String(key)}' start option is not supported yet: this SDK does not ` +
          `send it to the server. Remove it from the start options.`
      );
    }
  }
  // A call carries one argument value. Sending only the first of several would
  // drop the rest without a word.
  if (options.args !== undefined && options.args.length > 1) {
    throw new ClientError(
      `A workflow takes one input, but args has ${options.args.length} values. ` +
        `Pass them as one object: args: [{ ... }].`
    );
  }
  // The native layer would refuse an unknown policy too. Rejecting it here
  // gives an error that names the option and the values it accepts.
  const policy = options.workflowIdReusePolicy;
  if (policy !== undefined && !REUSE_POLICIES.includes(policy)) {
    throw new ClientError(
      `workflowIdReusePolicy must be one of ${REUSE_POLICIES.join(', ')}; got ${String(policy)}`
    );
  }
}

/** The attempts a retry policy allows when it leaves `maxAttempts` out, the
 * first one included: the SDKs' documented default. */
const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * The start the options ask for.
 */
function startMessage(
  options: WorkflowStartOptions,
  workflowId: string,
  taskQueue: string
): StartWorkflow {
  const executionTimeout = optionalDurationToMillis(
    options.workflowExecutionTimeout,
    'workflowExecutionTimeout'
  );
  const runTimeout = optionalDurationToMillis(options.workflowRunTimeout, 'workflowRunTimeout');
  const taskTimeout = optionalDurationToMillis(options.workflowTaskTimeout, 'workflowTaskTimeout');
  const retry = options.retryPolicy;
  const policy = options.workflowIdReusePolicy;
  return {
    workflowId,
    workflowType: options.workflowType,
    taskQueue,
    // The first argument is sent as a plain JSON value, not wrapped in a
    // Payload envelope, as in the Rust SDK.
    input: protocol.encodeJson(options.args && options.args.length > 0 ? options.args[0] : null),
    ...(executionTimeout !== undefined
      ? { executionTimeout: protocol.duration(executionTimeout) }
      : {}),
    ...(runTimeout !== undefined ? { runTimeout: protocol.duration(runTimeout) } : {}),
    ...(taskTimeout !== undefined ? { taskTimeout: protocol.duration(taskTimeout) } : {}),
    cronSchedule: options.cronSchedule ?? '',
    ...(retry
      ? {
          retryPolicy: {
            // A negative count reads as unlimited, as 0 does.
            maxAttempts: Math.max(0, Math.floor(retry.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
            ...(retry.initialInterval !== undefined
              ? {
                  initialInterval: protocol.duration(
                    Math.max(
                      0,
                      durationToMillis(retry.initialInterval, 'retryPolicy.initialInterval')
                    )
                  ),
                }
              : {}),
            ...(retry.maxInterval !== undefined
              ? {
                  maxInterval: protocol.duration(
                    Math.max(0, durationToMillis(retry.maxInterval, 'retryPolicy.maxInterval'))
                  ),
                }
              : {}),
            backoffCoefficient: retry.backoffCoefficient ?? 2.0,
            nonRetryableErrors: [...(retry.nonRetryableErrorTypes ?? [])],
          },
        }
      : {}),
    idReusePolicy:
      policy === undefined
        ? IdReusePolicy.UNSPECIFIED
        : ((IdReusePolicy as unknown as Record<string, IdReusePolicy>)[policy] ??
          IdReusePolicy.UNSPECIFIED),
    // The engine's defaults: priority 0, and fairness by the caller's
    // organization at weight 1.
    priority: 0,
    fairnessKey: '',
    fairnessWeight: 0,
  };
}

const LIST_ORDERS: Record<string, ListOrder> = {
  START_TIME_ASC: ListOrder.START_TIME_ASC,
  START_TIME_DESC: ListOrder.START_TIME_DESC,
  CLOSE_TIME_ASC: ListOrder.CLOSE_TIME_ASC,
  CLOSE_TIME_DESC: ListOrder.CLOSE_TIME_DESC,
};

/**
 * Client for starting and interacting with workflows on an Orcher server.
 *
 * Call {@link Client.connect} before any other operation. The client can also
 * invoke actor operations and list or search workflow executions.
 *
 * @example
 * ```typescript
 * import { Client } from '@orcher/sdk';
 *
 * const client = new Client({
 *   serverUrl: 'http://localhost:50051',
 *   namespace: 'default'
 * });
 *
 * await client.connect();
 *
 * const handle = await client.startWorkflow({
 *   workflowId: 'my-workflow-1',
 *   workflowType: 'myWorkflow',
 *   taskQueue: 'my-queue',
 *   args: [{ data: 'hello' }]
 * });
 *
 * const result = await handle.result();
 * console.log('Result:', result);
 *
 * client.close();
 * ```
 */
export class Client implements Disposable {
  private native: NativeClientHandle | null = null;
  private disposed = false;
  private connected = false;

  /** The configuration, without the encryption keys. */
  private readonly config: Omit<ClientConfig, 'encryption'> & {
    serverUrl: string;
    namespace: string;
  };

  /**
   * The encryption keys, checked, in a form that is not printed with the
   * client.
   */
  private readonly encryption?: PayloadEncryption;

  /**
   * Create a client. The connection is not opened until {@link Client.connect}.
   *
   * TLS follows the URL scheme (`https` enables it) unless `config.tls` is set.
   *
   * @param config - Client configuration
   * @throws {ClientError} If `serverUrl` is not a URL,
   *   `encryption.key` is not exactly 32 bytes, or `compression` is not `'gzip'`
   *
   * @example
   * ```typescript
   * const client = new Client({
   *   serverUrl: 'http://localhost:50051',
   *   namespace: 'default',
   *   identity: 'my-client'
   * });
   * ```
   */
  constructor(config: ClientConfig = {}) {
    // TLS follows the URL scheme unless set explicitly; see tlsForUrl.
    // The keys are kept apart from the rest, in a form that is not printed.
    // An empty value in code counts as not given.
    const { encryption, ...rest } = config;
    const serverUrl = serverUrlOr(config.serverUrl);
    this.config = {
      ...rest,
      serverUrl,
      namespace: namespaceOr(config.namespace),
      apiKey: Client.apiKey(config),
      tls: tlsForUrl(serverUrl, config.tls),
    };
    this.validateConfig();
    optionalDurationToMillis(config.timeout, 'timeout');
    const invalid = (message: string) => new ClientError(message);
    this.config.compression = checkedCompression(config.compression, invalid);
    this.encryption = PayloadEncryption.from(encryption, invalid);
  }

  /**
   * Connect to the Orcher server.
   *
   * Must be called before any other operation. Calling it again while
   * connected does nothing.
   *
   * @throws {OrcherError} If the connection fails
   *
   * @example
   * ```typescript
   * await client.connect();
   * ```
   */
  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    this.ensureNotDisposed();

    try {
      const nativeModule = getNativeModule();
      // The core's warnings reach the console from here on, or the logger of
      // a worker that runs.
      forwardCoreLogs();

      // The direct bindings return a Promise; the FFI bindings return the
      // handle synchronously.
      const result = nativeModule.clientConnect({
        ...this.config,
        timeout: optionalDurationToMillis(this.config.timeout, 'timeout'),
        encryption: this.encryption?.toClientConfig(),
      });
      // A promise from the binding is made in Node's own realm, so it is
      // recognised by its `then`, not as an instance of this realm's Promise.
      this.native = await result;

      this.connected = true;
    } catch (err) {
      throw wrapError(err, `Failed to connect to ${this.config.serverUrl}`);
    }
  }

  /**
   * Start a workflow execution.
   *
   * `workflowId` defaults to a random UUID and `taskQueue` to `default`. Only
   * the first element of `args` is sent as the workflow input, and it reaches
   * the workflow as its one argument, an array included.
   *
   * @param options - Workflow start options
   * @returns Workflow handle for the started workflow
   * @throws {OrcherError} If the workflow fails to start
   *
   * @example
   * ```typescript
   * const handle = await client.startWorkflow({
   *   workflowId: 'order-123',
   *   workflowType: 'processOrder',
   *   taskQueue: 'orders',
   *   args: [{
   *     orderId: 123,
   *     items: ['item1', 'item2']
   *   }]
   * });
   * ```
   */
  async startWorkflow<T = unknown>(options: WorkflowStartOptions): Promise<WorkflowHandle<T>> {
    // Validate the caller's options before the connection check: an option that
    // cannot be honored is a programming error, and reporting it should not
    // depend on connection state.
    rejectUnsupportedStartOptions(options);

    this.ensureConnected();

    // workflowId and taskQueue are optional, as in the Rust and Python SDKs:
    // a caller should not have to invent an id just to start a workflow.
    const workflowId = options.workflowId ?? randomUUID();
    const taskQueue = options.taskQueue ?? 'default';

    try {
      const answer = protocol.expect(
        await protocol.call(this.native!, {
          oneofKind: 'startWorkflow',
          startWorkflow: startMessage(options, workflowId, taskQueue),
        }),
        'started'
      );
      // Record the run this start created, so the handle can say which run it
      // is and a caller can tell it apart from the run a later refused start names.
      const started = answer.started.workflow;
      return new WorkflowHandle<T>(
        this.native!,
        started?.workflowId || workflowId,
        started?.runId || undefined
      );
    } catch (err) {
      throw wrapWorkflowError(
        err,
        `Failed to start workflow ${options.workflowType} (${options.workflowId ?? 'auto'})`,
        options.workflowId ?? options.workflowType
      );
    }
  }

  /**
   * Get a handle to an existing workflow, by its id.
   *
   * The handle addresses the latest run of that workflow id, which is what a
   * caller holding only a business key wants; `.forRun(runId)` gives a handle
   * to one run. Nothing is sent until the handle is used.
   *
   * @param workflowId - The workflow's id
   * @returns Workflow handle
   * @throws {OrcherError} If the handle cannot be created
   *
   * @example
   * ```typescript
   * const handle = client.getWorkflowHandle('order-123');
   * await handle.sendEvent('payment.status', { state: 'paid' });
   *
   * const firstRun = client.getWorkflowHandle('order-123').forRun(runId);
   * ```
   */
  getWorkflowHandle<T = unknown>(workflowId: string): WorkflowHandle<T>;
  /**
   * @deprecated Pass the workflow id, and take one run with `.forRun(runId)`:
   * `client.getWorkflowHandle(id).forRun(runId)`, as every SDK does.
   */
  getWorkflowHandle<T = unknown>(options: WorkflowHandleOptions): WorkflowHandle<T>;
  getWorkflowHandle<T = unknown>(target: string | WorkflowHandleOptions): WorkflowHandle<T> {
    this.ensureConnected();

    if (typeof target === 'string') {
      return new WorkflowHandle<T>(this.native!, target);
    }
    return new WorkflowHandle<T>(this.native!, target.workflowId, target.runId);
  }

  /**
   * List workflow executions with optional filters.
   *
   * Returns a paginated list of workflow summaries. Use `nextPageToken`
   * from the response to fetch subsequent pages.
   *
   * @param options - Filter, sort, and pagination options
   * @returns A page of workflow execution summaries
   * @throws {OrcherError} If the list operation fails
   *
   * @example
   * ```typescript
   * // List running workflows of a specific type
   * const page = await client.listWorkflows({
   *   workflowType: 'OrderProcessing',
   *   statusFilter: ['RUNNING'],
   *   pageSize: 50,
   * });
   *
   * for (const exec of page.executions) {
   *   console.log(exec.workflowId, exec.status);
   * }
   *
   * // Fetch next page
   * if (page.nextPageToken.length > 0) {
   *   const nextPage = await client.listWorkflows({
   *     nextPageToken: page.nextPageToken,
   *   });
   * }
   * ```
   */
  async listWorkflows(options: ListWorkflowsOptions = {}): Promise<WorkflowListPage> {
    this.ensureConnected();

    try {
      const answer = protocol.expect(
        await protocol.call(this.native!, {
          oneofKind: 'listWorkflows',
          listWorkflows: {
            pageSize: options.pageSize ?? 0,
            pageToken: new Uint8Array(options.nextPageToken ?? []),
            workflowType: options.workflowType ?? '',
            taskQueue: options.taskQueue ?? '',
            statuses: (options.statusFilter ?? []).map(protocol.protocolStatus),
            order: options.sortOrder
              ? (LIST_ORDERS[options.sortOrder] ?? ListOrder.UNSPECIFIED)
              : ListOrder.UNSPECIFIED,
          },
        }),
        'page'
      );
      return protocol.listPage(answer.page);
    } catch (err) {
      throw wrapError(err, 'Failed to list workflows');
    }
  }

  /**
   * Search workflow executions with a query string.
   *
   * Supports SQL-like query strings for advanced filtering on workflow
   * attributes including custom search attributes.
   *
   * @param query - SQL-like query string
   * @param options - Pagination options
   * @returns A page of matching workflow execution summaries
   * @throws {OrcherError} If the search operation fails
   *
   * @example
   * ```typescript
   * const page = await client.searchWorkflows(
   *   "WorkflowType = 'OrderProcessing' AND Status = 'Running'"
   * );
   *
   * console.log(`Found ${page.executions.length} workflows`);
   * ```
   */
  async searchWorkflows(
    query: string,
    options: SearchWorkflowsOptions = {}
  ): Promise<WorkflowListPage> {
    this.ensureConnected();

    try {
      const answer = protocol.expect(
        await protocol.call(this.native!, {
          oneofKind: 'searchWorkflows',
          searchWorkflows: {
            query,
            pageSize: options.pageSize ?? 0,
            pageToken: new Uint8Array(options.nextPageToken ?? []),
          },
        }),
        'page'
      );
      return protocol.listPage(answer.page);
    } catch (err) {
      throw wrapError(err, `Failed to search workflows with query: ${query}`);
    }
  }

  // Namespaces

  /**
   * Create a namespace. A namespace must exist before workflows can be
   * started in it.
   *
   * @param name - The namespace's name
   * @param retentionDays - How many days a finished workflow's history is
   *   kept. 0, the default, follows the engine's own period.
   */
  async createNamespace(
    name: string,
    retentionDays = 0,
    options: CreateNamespaceOptions = {}
  ): Promise<Namespace> {
    if (!(retentionDays >= 0)) {
      throw new ClientError('retentionDays must not be negative');
    }
    return this.namespaceCall(`create namespace ${name}`, {
      oneofKind: 'createNamespace',
      createNamespace: {
        name,
        retentionPeriodDays: 0,
        ...(retentionDays > 0 ? { retentionDays } : {}),
        description: options.description ?? '',
        ownerEmail: options.ownerEmail ?? '',
      },
    });
  }

  /** Fetch a namespace by its name. */
  async getNamespace(name: string): Promise<Namespace> {
    return this.namespaceCall(`get namespace ${name}`, {
      oneofKind: 'getNamespace',
      getNamespace: { name },
    });
  }

  /** List namespaces: at most `pageSize` of them, from `offset`. */
  async listNamespaces(options: { pageSize?: number; offset?: number } = {}): Promise<Namespace[]> {
    this.ensureConnected();
    try {
      const answer = protocol.expect(
        await protocol.call(this.native!, {
          oneofKind: 'listNamespaces',
          listNamespaces: { pageSize: options.pageSize ?? 100, pageOffset: options.offset ?? 0 },
        }),
        'namespaces'
      );
      return answer.namespaces.namespaces.map(protocol.namespace);
    } catch (err) {
      throw wrapError(err, 'Failed to list namespaces');
    }
  }

  /**
   * Change a namespace. What is left out stays as it is. A `retentionDays` of
   * 0 makes the namespace follow the engine's own period again.
   */
  async updateNamespace(name: string, options: UpdateNamespaceOptions): Promise<Namespace> {
    if (options.retentionDays !== undefined && !(options.retentionDays >= 0)) {
      throw new ClientError('retentionDays must not be negative');
    }
    return this.namespaceCall(`update namespace ${name}`, {
      oneofKind: 'updateNamespace',
      updateNamespace: {
        name,
        description: options.description ?? '',
        ownerEmail: options.ownerEmail ?? '',
        retentionPeriodDays: 0,
        ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
      },
    });
  }

  /** Deprecate a namespace, so no new workflows can be started in it. */
  async deprecateNamespace(name: string): Promise<void> {
    await this.namespaceDone(`deprecate namespace ${name}`, {
      oneofKind: 'deprecateNamespace',
      deprecateNamespace: { name },
    });
  }

  /** Delete a namespace (the engine keeps it, marked deleted). */
  async deleteNamespace(name: string): Promise<void> {
    await this.namespaceDone(`delete namespace ${name}`, {
      oneofKind: 'deleteNamespace',
      deleteNamespace: { name },
    });
  }

  private async namespaceCall(what: string, call: protocol.Call): Promise<Namespace> {
    this.ensureConnected();
    try {
      const answer = protocol.expect(await protocol.call(this.native!, call), 'namespace');
      return protocol.namespace(answer.namespace);
    } catch (err) {
      throw wrapError(err, `Failed to ${what}`);
    }
  }

  private async namespaceDone(what: string, call: protocol.Call): Promise<void> {
    this.ensureConnected();
    try {
      await protocol.call(this.native!, call);
    } catch (err) {
      throw wrapError(err, `Failed to ${what}`);
    }
  }

  // Actor operations

  /**
   * Get a typed actor reference for invoking operations.
   *
   * Returns a proxy object where each method call is routed to the server
   * as an actor operation invocation. The proxy strips the `ctx` parameter
   * and preserves full input/output type inference.
   *
   * @param actorClass - The actor class decorated with @Actor()
   * @param key - The actor instance key (e.g., user ID, cart ID)
   * @returns A typed proxy with operation methods
   *
   * @example
   * ```typescript
   * const cart = client.actor(ShoppingCart, 'user-123');
   * const result = await cart.addItem({ name: 'book', price: 10 });
   * // result is typed as Cart
   *
   * const total = await cart.getTotal();
   * // total is typed as number
   * ```
   */
  actor<T>(actorClass: Type<T>, key: string): ActorRef<T> {
    this.ensureConnected();
    const actorName = getActorName(actorClass) ?? actorClass.name;
    return createActorProxy(actorClass, actorName, key, this);
  }

  /** @deprecated Use {@link Client.actor}, the name every SDK uses. */
  actorRef<T>(actorClass: Type<T>, key: string): ActorRef<T> {
    return this.actor(actorClass, key);
  }

  /**
   * Invoke an actor operation by name, without type information.
   *
   * Use this for cross-service or dynamic invocations where the actor class
   * is not available at compile time. The payload and result are JSON.
   *
   * @param actorName - Actor type name
   * @param key - Actor instance key
   * @param operation - Operation name
   * @param payload - Optional operation payload
   * @returns The operation result, or `undefined` if it returned nothing
   * @throws {OrcherError} If the native module does not support actors or the call fails
   *
   * @example
   * ```typescript
   * const result = await client.invokeActor('ShoppingCart', 'user-123', 'addItem', {
   *   name: 'book',
   *   price: 10
   * });
   * ```
   */
  async invokeActor(
    actorName: string,
    key: string,
    operation: string,
    payload?: any
  ): Promise<any> {
    this.ensureConnected();

    try {
      const payloadBytes =
        payload !== undefined
          ? new TextEncoder().encode(JSON.stringify(payload))
          : new Uint8Array(0);

      const answer = protocol.expect(
        await protocol.call(this.native!, {
          oneofKind: 'invokeActor',
          invokeActor: {
            actorName,
            key,
            operation,
            payload: payloadBytes,
            idempotencyKey: '',
            // 0 runs the operation at the engine's default priority.
            priority: 0,
          },
        }),
        'value'
      );
      const resultBytes = answer.value;
      if (resultBytes.length > 0) {
        return parseJson(new TextDecoder().decode(resultBytes), "a workflow's result");
      }
      return undefined;
    } catch (err) {
      const failed = actorOperationFailure(err, actorName, key, operation);
      if (failed) {
        throw failed;
      }
      throw wrapError(
        err,
        `Failed to invoke actor operation ${actorName}.${operation} (key=${key})`
      );
    }
  }

  /**
   * Read a stream an actor instance's operations write, live.
   *
   * Across every operation the reader never ends, so a chat UI can follow a
   * conversation turn after turn; with `operationId`, it reads only the
   * chunks that operation wrote and ends once it has finished.
   *
   * @example
   * ```typescript
   * for await (const chunk of client.actorStream('Conversation', chatId, 'tokens')) {
   *   process.stdout.write(String(chunk.value));
   * }
   * ```
   */
  actorStream(
    actorName: string,
    key: string,
    name: string = DEFAULT_STREAM,
    options: StreamReadOptions & { operationId?: string } = {}
  ): StreamReader {
    this.ensureConnected();
    return new StreamReader(
      async (read) => {
        try {
          return protocol.expect(
            await protocol.call(this.native!, { oneofKind: 'readStream', readStream: read }),
            'streamChunks'
          ).streamChunks;
        } catch (err) {
          throw wrapError(
            err,
            `Failed to read stream ${read.stream} of actor ${actorName} (key=${key})`
          );
        }
      },
      {
        oneofKind: 'actor',
        actor: { actorName, key, operationId: options.operationId ?? '' },
      },
      name,
      options,
      false
    );
  }

  /**
   * Close the connection to the Orcher server.
   *
   * After closing, the client cannot be used until {@link Client.connect} is
   * called again. Closing a client that is not connected does nothing.
   *
   * @throws {OrcherError} If closing fails
   *
   * @example
   * ```typescript
   * client.close();
   * ```
   */
  close(): void {
    if (!this.connected || !this.native) {
      return;
    }

    try {
      const nativeModule = getNativeModule();
      nativeModule.clientClose(this.native);
      this.native = null;
      this.connected = false;
    } catch (err) {
      throw wrapError(err, 'Failed to close client');
    }
  }

  /**
   * Close the connection and release resources permanently.
   *
   * After disposal the client cannot be used, even after `connect()`. Errors
   * while closing are ignored.
   */
  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      if (this.connected && this.native) {
        try {
          const nativeModule = getNativeModule();
          nativeModule.clientClose(this.native);
        } catch {
          // Ignore errors during disposal
        }
        this.native = null;
        this.connected = false;
      }
    }
  }

  /**
   * Dispose the client at the end of a `using` block.
   *
   * @example
   * ```typescript
   * {
   *   using client = new Client({ ... });
   *   await client.connect();
   *   // Use client...
   * } // Automatically disposed here
   * ```
   */
  [Symbol.dispose](): void {
    this.dispose();
  }

  /** Whether the client currently holds an open connection. */
  isConnected(): boolean {
    return this.connected && this.native !== null;
  }

  private static apiKey(config: ClientConfig): string | undefined {
    try {
      return apiKeyOr(config.apiKey, config.noApiKey);
    } catch (error) {
      throw new ClientError((error as Error).message);
    }
  }

  private validateConfig(): void {
    if (!this.config.serverUrl || this.config.serverUrl.trim().length === 0) {
      throw new ClientError('serverUrl is required');
    }

    if (!this.config.namespace || this.config.namespace.trim().length === 0) {
      throw new ClientError('namespace is required');
    }

    try {
      new URL(this.config.serverUrl);
    } catch {
      throw new ClientError(`Invalid serverUrl: ${this.config.serverUrl} (must be a valid URL)`);
    }
  }

  private ensureConnected(): void {
    this.ensureNotDisposed();

    if (!this.connected || !this.native) {
      throw new ClientError('Client is not connected. Call connect() first.');
    }
  }

  private ensureNotDisposed(): void {
    if (this.disposed) {
      throw new ClientError('Client has been disposed');
    }
  }
}
