/**
 * Streams: what a running task or actor operation writes as it goes, such as
 * a model's tokens or progress, for clients to read live.
 *
 * A task writes to its workflow run's streams with `ctx.stream(name)`, an
 * exclusive actor operation to its actor instance's. A client reads either
 * with `handle.stream(name)` or `client.actorStream(actor, key, name)`, from
 * any offset, and can resume after a disconnect from the last offset it saw.
 * A stream is created by its first chunk.
 *
 * @packageDocumentation
 */

import { StreamAppend, StreamAppended } from './core/generated/host';
import type { ReadStream, StreamChunks } from './core/generated/client';
import { parseJson } from './core/json-text';
import { durationToMillis, type Duration } from './workflow/types';

/** The stream a `stream()` call without a name writes or reads. */
export const DEFAULT_STREAM = 'default';

/** The longest one read waits for a new chunk, as the engine allows. */
const MAX_WAIT_MS = 300_000;

/** Who writes a stream, as the host message names it. @internal */
export type StreamWriterOf = StreamAppend['writer'];

/**
 * Hands an encoded `StreamAppend` to the worker host and resolves to its
 * encoded `StreamAppended`. @internal
 */
export type AppendStream = (append: Uint8Array) => Promise<Uint8Array>;

function checkName(name: string): void {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('A stream needs a name');
  }
}

/**
 * Writes to one stream. Get one from `ctx.stream(name)`.
 *
 * @example
 * ```typescript
 * for await (const token of model.stream(prompt)) {
 *   await ctx.stream('tokens').write(token);
 * }
 * ```
 */
export class StreamWriter {
  /** @internal */
  constructor(
    readonly name: string,
    private readonly append: AppendStream | undefined,
    private readonly writer: StreamWriterOf,
    private readonly onCancel?: () => void
  ) {
    checkName(name);
  }

  /**
   * Append `value`, JSON-encoded, and resolve to its offset in the stream.
   *
   * Each call is stored once: the worker resends a write that did not get
   * through, and a retried attempt's chunks are kept apart by attempt.
   */
  async write(value: unknown): Promise<number> {
    if (!this.append) {
      throw new Error('This context is not run by a worker, so it has no streams');
    }
    const json = JSON.stringify(value);
    if (json === undefined) {
      throw new TypeError(`A stream chunk must be JSON, got ${String(value)}`);
    }
    const encoder = new TextEncoder();
    const answer = StreamAppended.fromBinary(
      await this.append(
        StreamAppend.toBinary({
          writer: this.writer,
          chunks: [
            {
              stream: this.name,
              data: { data: encoder.encode(json), metadata: { encoding: encoder.encode('json') } },
            },
          ],
        })
      )
    );
    if (answer.cancelRequested) {
      this.onCancel?.();
    }
    const offset = answer.offsets[0];
    if (offset === undefined) {
      throw new Error('The worker host gave the stream write no offset');
    }
    return Number(offset);
  }
}

/** One chunk a client read from a stream. */
export interface StreamChunk {
  /** Where the chunk is in its stream, from 0. */
  offset: number;
  /** The chunk as written: the JSON encoding of what was written. */
  data: Uint8Array;
  /** The value written, decoded from its JSON. */
  value: unknown;
  /** The attempt of the task or operation that wrote it. */
  attempt: number;
  /** The task that wrote it; empty for an actor operation. */
  taskId: string;
  /** The actor operation that wrote it; empty for a task. */
  operationId: string;
  /** When the engine stored it. */
  writtenAt?: Date;
  /** The workflow run whose stream it is; empty for an actor's. */
  runId: string;
}

/** Where a reader starts and how it waits. */
export interface StreamReadOptions {
  /** The first chunk to read, from 0. Default 0. */
  offset?: number;
  /** How long one read waits for a new chunk before asking again. Default
   * 60 seconds, at most 5 minutes. */
  wait?: Duration;
}

/** Reads a stream once, as the client protocol carries it. @internal */
export type ReadStreamCall = (read: ReadStream) => Promise<StreamChunks>;

/**
 * Reads one stream, as an async iterable of {@link StreamChunk}.
 *
 * Get one from `handle.stream(name)` or `client.actorStream(actor, key,
 * name)`. It waits for new chunks as they are written and ends once the
 * stream is closed: a run's stream when its run has ended (going on into the
 * run that continues it), an actor operation's when that operation has
 * finished. A whole actor instance's stream never closes.
 *
 * `nextOffset` is where it reads next: keep it to resume later.
 *
 * @example
 * ```typescript
 * for await (const chunk of handle.stream('tokens')) {
 *   process.stdout.write(String(chunk.value));
 * }
 * ```
 */
export class StreamReader implements AsyncIterable<StreamChunk> {
  /** Where the reader reads next. */
  nextOffset: number;
  /** The first offset the engine still holds, as of the last read; chunks
   * before it were trimmed. */
  firstAvailableOffset = 0;
  private done = false;
  private readonly waitMs: number;

  /** @internal */
  constructor(
    private readonly readOnce: ReadStreamCall,
    private owner: ReadStream['owner'],
    readonly name: string,
    options: StreamReadOptions,
    private readonly followRuns: boolean
  ) {
    checkName(name);
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError(`An offset is a whole number of 0 or more, got ${offset}`);
    }
    this.nextOffset = offset;
    const wait = options.wait === undefined ? 60_000 : durationToMillis(options.wait, 'wait');
    this.waitMs = Math.min(wait, MAX_WAIT_MS);
  }

  /** The stream has ended and every chunk was read. */
  get closed(): boolean {
    return this.done;
  }

  /**
   * Read the chunks from `nextOffset` on, waiting for the first if none is
   * there yet, and move `nextOffset` past them. An empty array once the
   * stream is closed. `maxChunks` 0 takes the engine's default.
   */
  async read(maxChunks = 0): Promise<StreamChunk[]> {
    while (!this.done) {
      const answer = await this.readOnce({
        owner: this.owner,
        stream: this.name,
        offset: String(this.nextOffset),
        maxChunks,
        wait: {
          seconds: String(Math.floor(this.waitMs / 1000)),
          nanos: (this.waitMs % 1000) * 1_000_000,
        },
      });
      this.firstAvailableOffset = Number(answer.firstAvailableOffset);
      this.nextOffset = Number(answer.nextOffset);
      const decoder = new TextDecoder();
      const chunks = answer.chunks.map(
        (c): StreamChunk => ({
          offset: Number(c.offset),
          data: c.data,
          value: c.data.length === 0 ? null : parseJson(decoder.decode(c.data), 'a stream chunk'),
          attempt: c.attempt,
          taskId: c.taskId,
          operationId: c.operationId,
          writtenAt: c.writtenAt
            ? new Date(Number(c.writtenAt.seconds) * 1000 + Math.floor(c.writtenAt.nanos / 1e6))
            : undefined,
          runId: answer.runId,
        })
      );
      if (chunks.length > 0) {
        return chunks;
      }
      if (!answer.closed) {
        continue;
      }
      // Ended with every chunk read: go on with the run that continues this
      // one, if any.
      if (this.followRuns && answer.successorRunId && this.owner.oneofKind === 'workflow') {
        this.owner = {
          oneofKind: 'workflow',
          workflow: { workflowId: this.owner.workflow.workflowId, runId: answer.successorRunId },
        };
        this.nextOffset = 0;
      } else {
        this.done = true;
      }
    }
    return [];
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
    for (;;) {
      const chunks = await this.read();
      if (chunks.length === 0) {
        return;
      }
      yield* chunks;
    }
  }
}
