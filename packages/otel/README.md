# @orcher/otel

OpenTelemetry metrics and tracing for [Orcher](https://orcher.io) TypeScript workers. It uses the same metric names, labels and trace IDs as the other Orcher SDKs, so a dashboard or a trace looks the same whatever language a worker is written in.

```sh
npm install @orcher/otel @opentelemetry/api
```

```typescript
import { Worker, loggingInterceptor } from '@orcher/sdk';
import { metricsInterceptor, tracingInterceptor } from '@orcher/otel';

const worker = await Worker.builder()
  .serverUrl('http://localhost:50051')
  .taskQueue('orders')
  .interceptor(loggingInterceptor())
  .interceptor(metricsInterceptor())
  .interceptor(tracingInterceptor())
  .build();
```

Both use the program's global meter and tracer providers unless you pass `meterProvider` or `tracerProvider`.

## Metrics

| Metric                                                           | Labels                                        |
| ---------------------------------------------------------------- | --------------------------------------------- |
| `orcher.worker.workflow.started`, `.completed`, `.failed`        | `orcher.workflow.type`                        |
| `orcher.worker.workflow.duration` (seconds)                      | `orcher.workflow.type`, `orcher.outcome`      |
| `orcher.worker.task.started`, `.completed`, `.failed`, `.retry`  | `orcher.task.name`                            |
| `orcher.worker.task.duration` (seconds)                          | `orcher.task.name`, `orcher.outcome`          |
| `orcher.worker.actor.operation.started`, `.completed`, `.failed` | `orcher.actor.name`, `orcher.actor.operation` |
| `orcher.worker.actor.operation.duration` (seconds)               | the same, and `orcher.outcome`                |

A workflow run is counted and timed once, from when it started to when it ended, however often its code is replayed. The outcome is `completed`, `failed`, `cancelled` or `restarted_fresh`. A run that is cancelled or restarted fresh counts as neither completed nor failed. No metric carries a workflow ID, so the number of series stays bounded.

## Tracing

Each workflow run is one trace, whose ID comes from the run ID (the SHA-256 of it), as in every Orcher SDK. The trace holds the run's span (`workflow.<type>`, from the run's start to its end, sent once when the run ends) and the span of each task attempt (`task.<name>`). A task runs inside its span, so the spans of its own HTTP or database calls go under it. That needs a context manager, as the OpenTelemetry Node SDK sets up.

For the run's span to be the parent of its tasks' spans, give the tracer provider a `RunIdGenerator`:

```typescript
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { RunIdGenerator } from '@orcher/otel';

const provider = new TracerProvider({
  idGenerator: new RunIdGenerator(),
  spanProcessors: [new BatchSpanProcessor({ exporter })],
});
```

To trace only some runs, pass `sampleRatio`, the part of the runs to trace from 0 to 1, rather than setting a sampler on the provider. Every worker makes the same choice for a run, so a run is traced completely or not at all. A ratio of 0, the default, or of 1 or more traces every run, as in Go's `orcherotel`: to trace nothing, leave `tracingInterceptor` out.

A failure's message and stack trace are on its span, with the workflow ID or the actor's key, in plain text even when payloads are encrypted. Inputs and results are not.
