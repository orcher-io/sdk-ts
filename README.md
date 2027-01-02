<!-- banner -->
<p>
  <img alt="ORCHER TypeScript SDK" src="https://raw.githubusercontent.com/orcher-io/sdk-ts/main/assets/banner.svg#gh-dark-mode-only" width="100%">
  <img alt="ORCHER TypeScript SDK" src="https://raw.githubusercontent.com/orcher-io/sdk-ts/main/assets/banner-light.svg#gh-light-mode-only" width="100%">
</p>
<!-- /banner -->

<p align="center"><sub>Crash-proof workflows, written as plain async TypeScript.</sub></p>

<br />

<div>
  <a href="https://www.npmjs.com/package/@orcher/sdk"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fregistry.npmjs.org%2F%40orcher%2Fsdk%2Flatest&query=%24.version&prefix=v&style=flat-square&labelColor=0a0a0a&color=04B385&logo=npm&logoColor=white&label=npm&cacheSeconds=600" alt="npm"></a>
  <a href="https://github.com/orcher-io/sdk-ts/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/orcher-io/sdk-ts/ci.yml?branch=main&style=flat-square&labelColor=0a0a0a&color=38BDF0&logo=github&logoColor=white&label=CI" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-04B385?style=flat-square&labelColor=0a0a0a" alt="Apache 2.0"></a>
  <a href="https://docs.orcher.io"><img src="https://img.shields.io/badge/docs-docs.orcher.io-38BDF0?style=flat-square&labelColor=0a0a0a" alt="docs"></a>
  <a href="https://discord.gg/38gKYBUqjZ"><img src="https://img.shields.io/badge/chat-Discord-04B385?style=flat-square&labelColor=0a0a0a&logo=discord&logoColor=white" alt="Discord"></a>
</div>

<br />

Write async functions; ORCHER journals each step and resumes interrupted runs where they stopped.

- <img height="14" src="https://octicons-col.vercel.app/sync/38BDF0"> **Durable**: every step journaled; crashed runs resume on another worker
- <img height="14" src="https://octicons-col.vercel.app/code/38BDF0"> **Plain TypeScript**: `@Workflow` and `@Task` decorated classes, or plain functions; no DSL
- <img height="14" src="https://octicons-col.vercel.app/history/38BDF0"> **Deterministic replay**: step ids, time and randomness stay the same on every replay
- <img height="14" src="https://octicons-col.vercel.app/iterations/38BDF0"> **Smart retries**: per-task policies and never-retry error types
- <img height="14" src="https://octicons-col.vercel.app/clock/38BDF0"> **Timers and events**: sleep for days or wait for an outside event
- <img height="14" src="https://octicons-col.vercel.app/git-branch/38BDF0"> **Child workflows**: compose and run workflows in parallel
- <img height="14" src="https://octicons-col.vercel.app/database/38BDF0"> **Actors**: stateful objects with a single writer per key
- <img height="14" src="https://octicons-col.vercel.app/beaker/38BDF0"> **Testing**: run workflows in memory with mocks and a fake clock
- <img height="14" src="https://octicons-col.vercel.app/shield-lock/38BDF0"> **Multi-tenant**: API keys, organizations and namespaces built in

<br />

### <img height="16" src="https://octicons-col.vercel.app/download/38BDF0"> Install

```bash
npm install @orcher/sdk
```

Workflows and tasks are decorated classes, so enable decorators in
`tsconfig.json`:

```json
{
  "compilerOptions": {
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true
  }
}
```

> [!NOTE]
> You need Node.js 22 or later and an ORCHER engine to run workflows against.
> The SDK runs on a native core; npm installs the prebuilt one for your
> platform (macOS arm64 and x64, Linux x64 and arm64 with glibc or musl). The
> SDK is pre-1.0: the API may change between minor releases, and every
> breaking change is listed in [CHANGELOG.md](packages/sdk/CHANGELOG.md).

<br />

### <img height="16" src="https://octicons-col.vercel.app/play/38BDF0"> Quick start

Define tasks as methods of a `@Tasks()` class and a workflow as a
`@Workflow()` class with a `run` method. Both register themselves when their
module is imported, and the worker runs everything registered:

```typescript
import {
  Task, Tasks, Worker, Workflow, createTaskRefs,
  type TaskContext, type WorkflowContext,
} from '@orcher/sdk';

interface Order {
  id: string;
  email: string;
}

@Tasks()
export class OrderTasks {
  @Task({ retryPolicy: { maxAttempts: 3 } })
  async sendConfirmation(_ctx: TaskContext, order: Order): Promise<string> {
    return `sent confirmation for ${order.id} to ${order.email}`;
  }
}

export const orderTasks = createTaskRefs(OrderTasks);

@Workflow({ name: 'confirm-order' })
export class ConfirmOrder {
  async run(ctx: WorkflowContext, order: Order): Promise<string> {
    return ctx.executeTask(orderTasks.sendConfirmation, order);
  }
}

const worker = await Worker.builder()
  .serverUrl('http://localhost:50051')
  .namespace('default')
  .taskQueue('orders')
  .build();

await worker.run();
```

A `@Tasks()` class can take constructor dependencies, which the worker injects
for each task run; a workflow class takes none, because it is replayed.

<details>
<summary>Prefer plain functions? The same workflow without decorators</summary>

<br />

```typescript
import { task, workflow, type TaskContext, type WorkflowContext } from '@orcher/sdk';

export const sendConfirmation = task({
  name: 'send-confirmation',
  retryPolicy: { maxAttempts: 3 },
  execute: async (_ctx: TaskContext, order: Order) =>
    `sent confirmation for ${order.id} to ${order.email}`,
});

export const confirmOrder = workflow({
  name: 'confirm-order',
  run: async (ctx: WorkflowContext, order: Order) => ctx.executeTask(sendConfirmation, order),
});
```

</details>

Start it from any process and wait for the result:

```typescript
import { Client } from '@orcher/sdk';

const client = new Client({ serverUrl: 'http://localhost:50051', namespace: 'default' });
await client.connect();

const handle = await client.startWorkflow<string>({
  workflowType: 'confirm-order',
  taskQueue: 'orders',
  args: [{ id: 'order-1', email: 'ada@example.com' }],
});
const receipt = await handle.result();
```

> [!TIP]
> Workflow code is replayed from its history every time it resumes, so it must
> be deterministic. Do I/O and anything else that touches the outside world in
> tasks, and use `ctx.time`, `ctx.random` and `ctx.sleep()` in workflows.

<br />

### <img height="16" src="https://octicons-col.vercel.app/book/38BDF0"> Guide

<details>
<summary><b>Timers</b>: sleep for minutes or months</summary>

<br />

A timer is recorded by the engine, so no worker is busy while it runs, and a
restart doesn't reset it:

```typescript
import { Duration, Workflow, type WorkflowContext } from '@orcher/sdk';

@Workflow({ name: 'trial' })
export class Trial {
  async run(ctx: WorkflowContext, email: string): Promise<void> {
    await ctx.sleep(Duration.fromDays(14));
    await ctx.executeTask(accountTasks.sendTrialEnded, email);
  }
}
```

</details>

<details>
<summary><b>Events</b>: wait for something outside the workflow</summary>

<br />

A workflow can park until a named event arrives, optionally with a deadline:

```typescript
import { Duration, Workflow, type WorkflowContext } from '@orcher/sdk';

@Workflow({ name: 'approval' })
export class Approval {
  async run(ctx: WorkflowContext, requestId: string): Promise<string> {
    const approval = await ctx.waitForEventWithTimeout<boolean>('approved', Duration.fromDays(3));
    if (!approval.arrived) return `${requestId} expired`;
    return approval.value ? `${requestId} approved` : `${requestId} rejected`;
  }
}
```

Send the event from a client:

```typescript
const handle = client.getWorkflowHandle('approval-42');
await handle.sendEvent('approved', true);
```

Cancel it the same way, optionally limiting how long its cleanup may take before the engine terminates it. Engines from before cancellation cleanup ignore the limit and cancel at once:

```typescript
await handle.cancel({ cleanupTimeout: Duration.fromSeconds(30) });
```

An update can carry an id of your choosing, such as the id of the request that asked for it. A second call under the same id joins the update while it still waits for its answer, so a retry does not run the handler twice. From engine 0.9.0, a call under the id of an update the run already answered gets that first answer, also after the run has ended. Older engines can run the handler again once the update is answered, and before 0.8.0 only calls that reach the same engine join:

```typescript
const total = await handle.update<number>('addItem', item, { updateId: request.id });
```

</details>

<details>
<summary><b>Child workflows</b>: compose workflows from workflows</summary>

<br />

```typescript
import { Workflow, type WorkflowContext } from '@orcher/sdk';

@Workflow({ name: 'ship-order' })
export class ShipOrder {
  async run(ctx: WorkflowContext, orderId: string): Promise<string> {
    const label = await ctx.executeChildWorkflow<string>('print-label', orderId);
    return `${orderId} shipped with ${label}`;
  }
}
```

`ctx.startChildWorkflow()` returns a handle instead, to run several children
at once and collect their results later.

</details>

<details>
<summary><b>Retries</b>: decide which failures are worth retrying</summary>

<br />

A failure's type is the error's `name`, or its class name when it has none.
List the types never to retry in the task's policy. An error with a truthy
`nonRetryable` property is never retried, whatever the policy allows:

```typescript
import { Task, Tasks, type TaskContext } from '@orcher/sdk';

class CardDeclined extends Error {}

class AccountClosed extends Error {
  readonly nonRetryable = true;
}

@Tasks()
export class PaymentTasks {
  @Task({ retryPolicy: { maxAttempts: 5, nonRetryableErrorTypes: ['CardDeclined'] } })
  async charge(_ctx: TaskContext, orderId: string): Promise<string> {
    // Runs once:
    throw new CardDeclined(`card declined for ${orderId}`);
    // Also runs once, listed or not:
    // throw new AccountClosed(`account closed for ${orderId}`);
  }
}
```

Any other error is retried. Set `name` in the constructor if your build
minifies class names.

A workflow is marked the same way: an error with a truthy `nonRetryable`
thrown from workflow code fails the workflow without a retry, whatever its
retry policy allows. Any other error a workflow throws is retried as its
policy says.

A workflow that catches the failure reads its type and whether the task was
cancelled from the `WorkflowError`:

```typescript
try {
  await ctx.executeTask(charge, orderId);
} catch (e) {
  // Anything but a task failure goes on up.
  if (!(e instanceof WorkflowError) || e.taskErrorType === undefined) throw e;
  if (e.isTaskCancelled) {
    // the task was cancelled
  } else if (e.taskErrorType === 'CardDeclined') {
    // ask for another card
  }
}
```

</details>

<details>
<summary><b>Large payloads</b>: what fits, and what happens when it doesn't</summary>

<br />

Workers and clients send and receive gRPC messages of up to 32 MiB; set
`ORCHER_MAX_MESSAGE_BYTES` to change that. The engine accepts one payload (an
input, a result, an event) of up to 8 MiB unless configured otherwise. A task
whose result is too large fails straight away with a `PayloadTooLarge` failure
that says how large it was, and is not retried: store large data elsewhere and
pass a reference.

</details>

<details>
<summary><b>Encryption</b>: payloads the engine cannot read</summary>

<br />

Give a client and a worker the same 32-byte key and every payload is encrypted
with AES-256-GCM before it leaves the process and decrypted after it arrives.
The engine never holds the key: it stores ciphertext and returns it unchanged,
so the values cannot be read in its database or its dashboard. Your workflow
and task code is unchanged and sees plain values.

```typescript
import { Client, Worker } from '@orcher/sdk';

// 32 random bytes, from your secret store. Make one with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
const key = Buffer.from(process.env.ORCHER_PAYLOAD_KEY!, 'base64');

const worker = new Worker({
  serverUrl: 'http://localhost:50051',
  namespace: 'default',
  taskQueue: 'orders',
  encryption: { key, keyId: '2026-11' },
});

const client = new Client({
  serverUrl: 'http://localhost:50051',
  namespace: 'default',
  encryption: { key, keyId: '2026-11' },
});
```

Both `ClientConfig` and `WorkerOptions` take the same two options:

| Option                      | Type                         | What it does                                                                                                              |
| --------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `encryption.key`            | `Uint8Array`                 | The key to encrypt with. Exactly 32 bytes; any other length throws when the client or worker is constructed.              |
| `encryption.keyId`          | `string`                     | A name for the key, stored unencrypted beside each payload. Needed to rotate the key later; never derive it from the key. |
| `encryption.decryptionKeys` | `Record<string, Uint8Array>` | Keys used only for reading, by key id. Nothing is encrypted with them.                                                    |
| `compression`               | `'gzip'`                     | Compresses every payload. With `encryption` too, a payload is compressed first and then encrypted.                        |

**What is encrypted:** workflow inputs and results, task inputs and results,
step results, event payloads, query and update arguments and answers, child
workflow inputs and results, heartbeat details, actor operation arguments and
results, and actor state.

**What is not encrypted:** workflow, task, event, query, update and actor
names; workflow, run and actor ids; task queues; labels; annotations; headers;
and error messages and stack traces. The engine needs these to route and show
work, so keep secrets out of them. In particular, do not put a secret in an
error message or in a workflow id.

**Every party needs the same key.** A client and every worker that exchange
payloads must be given the same `encryption` and `compression` settings. A
worker with a different key, or with none, cannot read what it is handed: it
logs an error and gives the workflow back to the engine, so the workflow stays
waiting rather than failing, and runs once a worker with the right key picks
it up. A task or actor operation whose input cannot be read is failed with the
reason. A client with the wrong key, or none, gets an error when it reads a
result or an answer. No handler ever runs on a payload it could not decrypt.

**Rotating the key.** Name the key from the start (`keyId`). To rotate, give
every worker and client the new key as `key` with a new `keyId`, and the old
one under its id in `decryptionKeys`:

```typescript
encryption: {
  key: newKey,
  keyId: '2027-01',
  decryptionKeys: { '2026-11': oldKey },
}
```

Payloads written before the rotation stay readable, and everything new is
written with the new key. Deploy the new key as a decryption key everywhere
before any process starts encrypting with it. A payload encrypted without a
`keyId` can only be read by a process whose `key` is that key.

Payloads written before encryption was turned on stay readable after it is.
Encrypted values cannot be searched or shown by the engine. The key is never
logged, and is left out when a client, a worker or its configuration is
printed.

</details>

<details>
<summary><b>Time and randomness</b>: the replay-safe way</summary>

<br />

`ctx.time` reads the time the engine recorded, and `ctx.random` is seeded from
the run, so both give the same answer every time the workflow is replayed:

```typescript
import { Workflow, type WorkflowContext } from '@orcher/sdk';

@Workflow({ name: 'invoice' })
export class Invoice {
  async run(ctx: WorkflowContext, customer: string): Promise<string> {
    const number = ctx.random.uuid();
    const issuedAt = ctx.time.now();
    return `invoice ${number} for ${customer}, issued at ${issuedAt.toISOString()}`;
  }
}
```

</details>

<details>
<summary><b>Changing a workflow</b>: runs in flight keep their path</summary>

<br />

Guard a change with `ctx.patched('id')`. Runs that already passed that point on the
old code replay the old path; new runs, and runs that reach the point for the first
time, take the new one, and the engine labels them `orcher.patch.<id>`:

```typescript
@Workflow({ name: 'checkout' })
export class Checkout {
  async run(ctx: WorkflowContext, order: string): Promise<string> {
    if (ctx.patched('fraud-check')) {
      await ctx.executeTask(checkFraud, order);
    }
    return ctx.executeTask(charge, order);
  }
}
```

Once no run without the label is left, drop the old branch.

</details>

<details>
<summary><b>Testing</b>: run workflows in memory</summary>

<br />

`@orcher/sdk/testing` runs a workflow without an engine, with its tasks
mocked by name (a task's name is its method name unless `@Task` sets one):

```typescript
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkflowContext } from '@orcher/sdk';
import { TestWorkflowEnvironment } from '@orcher/sdk/testing';

test('confirms the order', async () => {
  const env = await TestWorkflowEnvironment.create();
  env.mockTask('sendConfirmation').returns('sent');

  const receipt = await env.executeWorkflow(
    (ctx: WorkflowContext, order: Order) => new ConfirmOrder().run(ctx, order),
    { id: 'order-1', email: 'ada@example.com' },
  );

  assert.equal(receipt, 'sent');
  await env.cleanup();
});
```

Mocks can also fail, return a sequence or compute their result, and the
environment controls the clock. See the
[testing guide](packages/sdk/src/testing/README.md).

</details>

<br />

### <img height="16" src="https://octicons-col.vercel.app/package/38BDF0"> Packages

| Package | What it is |
|---------|------------|
| [`@orcher/sdk`](https://www.npmjs.com/package/@orcher/sdk) | The SDK: workflows, tasks, actors, the worker and the client |
| `@orcher/sdk/testing` | In-memory test environment, task mocks and a mock clock |
| `@orcher/sdk-<platform>` | The prebuilt native core, one package per platform; installed for you |

Depend on `@orcher/sdk` alone; npm installs the right native package for
your platform.

<br />

### <img height="16" src="https://octicons-col.vercel.app/heart/38BDF0"> Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md)
for how to build, test and propose a change.

### <img height="16" src="https://octicons-col.vercel.app/law/38BDF0"> License

Licensed under the [Apache License, Version 2.0](LICENSE).

<sub>TypeScript and the TypeScript logo are trademarks of Microsoft, shown here to indicate the language this SDK is for.</sub>
