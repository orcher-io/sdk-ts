//! The worker, as a binding over sdk-core's worker host.
//!
//! The host runs one worker's plumbing: core's workflow, task and actor
//! drivers built from one configuration, the worker's registration and
//! heartbeats, sessions, and a draining shutdown. TypeScript pulls work from
//! it when it has room to run some, runs it, and hands back the outcome.
//!
//! Messages cross as their protobuf encoding (`orcher.kernel.v1` and
//! `orcher.host.v1`), as the host's encoded view gives and takes them, and
//! are decoded with protobuf-ts on the TypeScript side:
//!
//! - `hostNextActivation` / `hostCompleteActivation`: `RunActivation` and
//!   `RunActivationResult`.
//! - `hostNextTask` / `hostCompleteTask`: `TaskAssignment` and `TaskOutcome`,
//!   with `hostHeartbeat` and `hostTaskCancelled` for a running task.
//! - `hostAppendStream`: a `StreamAppend` from a running task or actor
//!   operation, answered with a `StreamAppended`.
//! - `hostNextActorOperation` / `hostCompleteActorOperation`:
//!   `ActorOperation` and `ActorResult`, with the actor state calls.
//!
//! A pull resolves `null` once the host has stopped and handed over
//! everything it took; it never wakes up empty-handed before then. Errors
//! cross tagged with their `ErrorCode` (see `error_code`).

use std::time::Duration;

use neon::prelude::*;
use neon::types::buffer::TypedArray;
use serde::Deserialize;

use orcher_sdk_core::{
    ActorHandler, EncodedHost, Host, HostConfig, PressureLimits, Registrations, StateScope,
    TlsConfig,
};

use crate::error_code::{tagged, tagged_as};
use crate::runtime::{IntoJs, Runtime};
use crate::seal::{EncryptionJson, SealSettings};

/// The running worker host JavaScript holds, boxed.
pub struct HostHandle {
    host: Host,
    /// The same host, giving and taking its messages encoded.
    encoded: EncodedHost,
}

impl Finalize for HostHandle {}

impl IntoJs for HostHandle {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.boxed(self).upcast())
    }
}

/// The worker's configuration, as `hostStart` reads it from JSON. Every
/// option left out keeps the host's default.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigJson {
    server_url: String,
    task_queue: String,
    namespace: String,
    identity: Option<String>,
    api_key: Option<String>,
    organization_id: Option<String>,
    version_id: Option<String>,
    tls: Option<TlsJson>,
    max_concurrent_workflows: Option<u32>,
    max_concurrent_tasks: Option<u32>,
    max_concurrent_actor_operations: Option<u32>,
    workflow_pollers: Option<usize>,
    task_pollers: Option<usize>,
    actor_pollers: Option<usize>,
    heartbeat_interval_ms: Option<u64>,
    max_sessions: Option<usize>,
    shutdown_grace_ms: Option<u64>,
    /// How many runs' code the worker holds between activations; 0 or
    /// absent, none.
    max_live_runs: Option<usize>,
    /// The limits over which the worker claims no new work; none, none.
    pressure_limits: Option<PressureLimitsJson>,
    sdk_name: Option<String>,
    sdk_version: Option<String>,
    /// `gzip`, to compress every payload.
    compression: Option<String>,
    /// How the worker takes work: `poll` (the default) or `stream`.
    transport: Option<String>,
    /// The keys every payload is encrypted and decrypted with, as base64.
    /// Its debug output holds no key.
    encryption: Option<EncryptionJson>,
}

/// The limits over which the worker claims no new work (`worker/pressure`).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PressureLimitsJson {
    max_loop_delay_ms: Option<u64>,
    max_memory_bytes: Option<u64>,
    max_cpu: Option<f64>,
}

impl PressureLimitsJson {
    fn into_limits(self) -> PressureLimits {
        let mut limits = PressureLimits::new();
        if let Some(ms) = self.max_loop_delay_ms {
            limits = limits.with_max_loop_delay(Duration::from_millis(ms));
        }
        if let Some(bytes) = self.max_memory_bytes {
            limits = limits.with_max_memory_bytes(bytes);
        }
        if let Some(share) = self.max_cpu {
            limits = limits.with_max_cpu(share);
        }
        limits
    }
}

/// TLS settings: the files to read, or none of them for TLS verified against
/// the system trust store.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TlsJson {
    ca_path: Option<String>,
    cert_path: Option<String>,
    key_path: Option<String>,
    reject_unauthorized: Option<bool>,
}

/// What the worker runs, as `hostStart` reads it from JSON.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistrationsJson {
    #[serde(default)]
    workflow_types: Vec<String>,
    #[serde(default)]
    task_types: Vec<String>,
    #[serde(default)]
    actor_handlers: Vec<ActorHandlerJson>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActorHandlerJson {
    actor_name: String,
    operation: String,
    #[serde(default)]
    shared: bool,
}

fn read_file(what: &str, path: &str) -> Result<Vec<u8>, String> {
    std::fs::read(path).map_err(|e| {
        tagged_as(
            "INVALID_ARGUMENT",
            e,
            &format!("cannot read the {what} '{path}'"),
        )
    })
}

impl TlsJson {
    fn into_core(self) -> Result<TlsConfig, String> {
        // Certificate verification cannot be turned off by the transport;
        // the option is refused rather than ignored.
        if self.reject_unauthorized == Some(false) {
            return Err(tagged_as(
                "INVALID_ARGUMENT",
                "certificate verification cannot be disabled; supply the server's CA as \
                 tls.caPath instead",
                "tls.rejectUnauthorized: false is not supported",
            ));
        }
        let mut tls = TlsConfig::new();
        tls.ca_cert = self
            .ca_path
            .map(|p| read_file("CA certificate", &p))
            .transpose()?;
        tls.client_cert = self
            .cert_path
            .map(|p| read_file("client certificate", &p))
            .transpose()?;
        tls.client_key = self
            .key_path
            .map(|p| read_file("client key", &p))
            .transpose()?;
        Ok(tls)
    }
}

impl ConfigJson {
    fn into_host_config(self) -> Result<HostConfig, String> {
        let defaults = HostConfig::new(&self.server_url, &self.task_queue);
        let mut config = defaults
            .clone()
            .with_namespace(self.namespace)
            .with_concurrency(
                self.max_concurrent_workflows
                    .unwrap_or(defaults.max_concurrent_workflows),
                self.max_concurrent_tasks
                    .unwrap_or(defaults.max_concurrent_tasks),
                self.max_concurrent_actor_operations
                    .unwrap_or(defaults.max_concurrent_actor_operations),
            )
            .with_pollers(
                self.workflow_pollers.unwrap_or(defaults.workflow_pollers),
                self.task_pollers.unwrap_or(defaults.task_pollers),
                self.actor_pollers.unwrap_or(defaults.actor_pollers),
            )
            .with_sdk(
                self.sdk_name.unwrap_or_default(),
                self.sdk_version.unwrap_or_default(),
            )
            // A workflow failure is marked non-retryable only when the
            // workflow code raised it so (`answerActivation` in
            // `src/worker/activation.ts`).
            .with_protocol_version(orcher_sdk_core::worker_protocol::WORKFLOW_FAILURE_RETRYABILITY)
            // New runs take the kernel's step ids, random values and child
            // ids (`src/worker/activation.ts`); runs this SDK started before
            // keep its own.
            .with_step_ids([
                orcher_sdk_core::StepIdScheme::Kernel,
                orcher_sdk_core::StepIdScheme::TypescriptV0,
            ])
            // In a release check's activation no closure the history does not
            // record is run (`execute` in `src/workflow/context.ts`), so a
            // worker with a release takes part in checks of it.
            .with_verify_activations();
        if let Some(identity) = self.identity {
            config = config.with_identity(identity);
        }
        if let Some(api_key) = self.api_key {
            config = config.with_api_key(api_key);
        }
        if let Some(organization_id) = self.organization_id {
            config = config.with_organization_id(organization_id);
        }
        if let Some(version_id) = self.version_id {
            config = config.with_version_id(version_id);
        }
        if let Some(tls) = self.tls {
            config = config.with_tls(tls.into_core()?);
        }
        if let Some(ms) = self.heartbeat_interval_ms {
            config = config.with_heartbeat_interval(Duration::from_millis(ms));
        }
        if let Some(max_sessions) = self.max_sessions {
            config = config.with_max_sessions(max_sessions);
        }
        if let Some(ms) = self.shutdown_grace_ms {
            config = config.with_shutdown_grace(Duration::from_millis(ms));
        }
        // The worker holds runs between activations, and answers a
        // continuation of one it no longer holds as such (`worker/live-runs`).
        // It holds a run only when the activation says to and drops the runs
        // it is told to release, so the kernel decides which runs are held.
        if let Some(max_runs) = self.max_live_runs {
            config = config.with_live_runs(max_runs).with_kernel_held_live_runs();
        }
        // Over any of these the worker claims no new work; the loop delay is
        // what the worker reports (`worker/pressure`).
        if let Some(limits) = self.pressure_limits {
            config = config.with_pressure_limits(limits.into_limits());
        }
        match self.transport.as_deref() {
            None | Some("poll") => {}
            Some("stream") => config = config.with_transport(orcher_sdk_core::Transport::Stream),
            Some(other) => {
                return Err(tagged_as(
                    "INVALID_ARGUMENT",
                    format!("transport must be 'poll' or 'stream', not '{other}'"),
                    "unknown transport",
                ))
            }
        }
        // The seal belongs to the connection, which every driver of the host
        // (workflows, tasks, actors and their state) is built from.
        let seal = SealSettings {
            compression: self.compression,
            encryption: self
                .encryption
                .map(EncryptionJson::into_settings)
                .transpose()?,
        };
        if let Some(seal) = seal.into_seal()? {
            config.connection = config.connection.with_payload_seal(seal);
        }
        Ok(config)
    }
}

impl RegistrationsJson {
    fn into_registrations(self) -> Registrations {
        Registrations::new(self.workflow_types, self.task_types, [] as [&str; 0])
            .with_actor_handlers(self.actor_handlers.into_iter().map(|handler| {
                if handler.shared {
                    ActorHandler::shared(handler.actor_name, handler.operation)
                } else {
                    ActorHandler::exclusive(handler.actor_name, handler.operation)
                }
            }))
    }
}

/// The bytes of a `Buffer` or `Uint8Array` argument.
fn bytes_arg(cx: &mut FunctionContext, index: usize) -> NeonResult<Vec<u8>> {
    let value = cx.argument::<JsTypedArray<u8>>(index)?;
    Ok(value.as_slice(cx).to_vec())
}

/// The host a handle argument names.
fn host_arg(cx: &mut FunctionContext, index: usize) -> NeonResult<Host> {
    Ok(cx.argument::<JsBox<HostHandle>>(index)?.host.clone())
}

/// The encoded host a handle argument names.
fn encoded_arg(cx: &mut FunctionContext, index: usize) -> NeonResult<EncodedHost> {
    Ok(cx.argument::<JsBox<HostHandle>>(index)?.encoded.clone())
}

/// A host's refusal of an answer: `INVALID_ARGUMENT` for bytes that are not
/// the message, the error's own code otherwise.
fn refused(error: orcher_sdk_core::Error, context: &str) -> String {
    match error {
        orcher_sdk_core::Error::Protocol(_) => tagged_as("INVALID_ARGUMENT", error, context),
        error => tagged(&error, context),
    }
}

/// `hostStart(configJson: string, registrationsJson: string): Promise<HostHandle>`
///
/// Starts a worker: its drivers, its registration with the engine, and its
/// actor handlers' registration with the actor service. Rejects when nothing
/// is registered, the engine cannot be reached, a TLS file cannot be read, or
/// the actor service refuses the handlers.
pub fn host_start(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let config_json = cx.argument::<JsString>(0)?.value(&mut cx);
    let registrations_json = cx.argument::<JsString>(1)?.value(&mut cx);
    Runtime::global().execute::<_, _, String>(&mut cx, async move {
        let config: ConfigJson = serde_json::from_str(&config_json)
            .map_err(|e| tagged_as("INVALID_ARGUMENT", e, "invalid worker configuration"))?;
        let registrations: RegistrationsJson = serde_json::from_str(&registrations_json)
            .map_err(|e| tagged_as("INVALID_ARGUMENT", e, "invalid worker registrations"))?;
        let host = Host::start(
            config.into_host_config()?,
            registrations.into_registrations(),
        )
        .await
        .map_err(|e| tagged(&e, "the worker could not start"))?;
        let encoded = host.encoded();
        Ok(HostHandle { host, encoded })
    })
}

/// `hostNextActivation(host): Promise<Buffer | null>`
///
/// The next workflow activation, an encoded `RunActivation`; `null` once the
/// worker has stopped and handed over every activation it took.
pub fn host_next_activation(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    Runtime::global().execute_now_or_later::<_, _, String>(&mut cx, async move {
        Ok(host.next_activation().await)
    })
}

/// `hostCompleteActivation(host, result: Uint8Array): Promise<void>`
///
/// Answers an activation with an encoded `RunActivationResult`.
pub fn host_complete_activation(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    let bytes = bytes_arg(&mut cx, 1)?;
    Runtime::global().execute_now_or_later::<_, _, String>(&mut cx, async move {
        host.complete_activation(&bytes)
            .await
            .map_err(|e| refused(e, "the activation's answer was not taken"))
    })
}

/// `hostCheckpointActivation(host, progress: Uint8Array): void`
///
/// Hands over the calls the workflow's code has made so far in an activation
/// it is still running, an encoded `RunActivationResult` whose commands are
/// every call so far, in issue order, as the answer will carry them. Called
/// when an inline step finishes: the engine records its result at once, so a
/// crash later in the activation does not run the step again. Never waits.
pub fn host_checkpoint_activation(mut cx: FunctionContext) -> JsResult<JsUndefined> {
    let host = encoded_arg(&mut cx, 0)?;
    let bytes = bytes_arg(&mut cx, 1)?;
    match host.checkpoint_activation(&bytes) {
        Ok(()) => Ok(cx.undefined()),
        Err(e) => cx.throw_error(refused(e, "the calls made so far were not taken")),
    }
}

/// `hostReleaseRun(host, runId: string): void`
///
/// The worker no longer holds `runId`'s code: its next activation is a full
/// one. Never waits.
pub fn host_release_run(mut cx: FunctionContext) -> JsResult<JsUndefined> {
    let host = encoded_arg(&mut cx, 0)?;
    let run_id = cx.argument::<JsString>(1)?.value(&mut cx);
    host.release_run(&run_id);
    Ok(cx.undefined())
}

/// `hostReportPressure(host, pressure: Buffer): void`
///
/// How loaded the event loop is, an encoded `Pressure`: with a loop delay
/// limit set, the worker claims no new work while a report is over it. Never
/// waits. Throws for bytes that are not one.
pub fn host_report_pressure(mut cx: FunctionContext) -> JsResult<JsUndefined> {
    let host = encoded_arg(&mut cx, 0)?;
    let pressure = bytes_arg(&mut cx, 1)?;
    match host.report_pressure(&pressure) {
        Ok(()) => Ok(cx.undefined()),
        Err(e) => cx.throw_error(format!("not a pressure report: {e}")),
    }
}

/// `hostNextTask(host): Promise<Buffer | null>`
///
/// The next task, an encoded `TaskAssignment`; `null` once the worker has
/// stopped and handed over every task it took.
pub fn host_next_task(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    Runtime::global()
        .execute_now_or_later::<_, _, String>(&mut cx, async move { Ok(host.next_task().await) })
}

/// `hostHeartbeat(host, heartbeat: Uint8Array): Buffer`
///
/// Records a heartbeat from a running task's code, an encoded
/// `TaskHeartbeat` whose details are sent with the next heartbeat due, and
/// answers with an encoded `HeartbeatAnswer`, which says whether the task has
/// been asked to cancel.
pub fn host_heartbeat(mut cx: FunctionContext) -> JsResult<JsBuffer> {
    let host = encoded_arg(&mut cx, 0)?;
    let bytes = bytes_arg(&mut cx, 1)?;
    match host.heartbeat(&bytes) {
        Ok(answer) => JsBuffer::from_slice(&mut cx, &answer),
        Err(e) => cx.throw_error(refused(e, "the heartbeat was not taken")),
    }
}

/// `hostTaskCancelled(host, token: Uint8Array): Promise<boolean>`
///
/// Resolves `true` once a running task is asked to cancel, and `false` once
/// its outcome is reported (at once for a task the host does not hold).
pub fn host_task_cancelled(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    let token = bytes_arg(&mut cx, 1)?;
    Runtime::global().execute_now_or_later::<_, _, String>(&mut cx, async move {
        Ok(host.task_cancelled(&token).await)
    })
}

/// `hostCompleteTask(host, outcome: Uint8Array): Promise<void>`
///
/// Reports a task's outcome, an encoded `TaskOutcome`.
pub fn host_complete_task(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    let bytes = bytes_arg(&mut cx, 1)?;
    Runtime::global().execute_now_or_later::<_, _, String>(&mut cx, async move {
        host.complete_task(&bytes)
            .await
            .map_err(|e| refused(e, "the task's outcome was not taken"))
    })
}

/// `hostAppendStream(host, append: Uint8Array): Promise<Buffer>`
///
/// Appends chunks to a stream, an encoded `StreamAppend` from a running task
/// or an exclusive actor operation, and resolves to an encoded
/// `StreamAppended`: each chunk's offset, and whether the task has been asked
/// to cancel. The host resends a write that did not get through, so each
/// chunk is sent once.
pub fn host_append_stream(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    let bytes = bytes_arg(&mut cx, 1)?;
    Runtime::global().execute_now_or_later::<_, _, String>(&mut cx, async move {
        host.append_stream(&bytes)
            .await
            .map_err(|e| refused(e, "the stream write was not taken"))
    })
}

/// `hostNextActorOperation(host): Promise<Buffer | null>`
///
/// The next actor operation, an encoded `ActorOperation`; `null` once the
/// worker has stopped.
pub fn host_next_actor_operation(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    Runtime::global().execute_now_or_later::<_, _, String>(&mut cx, async move {
        Ok(host.next_actor_operation().await)
    })
}

/// `hostCompleteActorOperation(host, result: Uint8Array): Promise<void>`
///
/// Reports an actor operation's result, an encoded `ActorResult`.
pub fn host_complete_actor_operation(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = encoded_arg(&mut cx, 0)?;
    let bytes = bytes_arg(&mut cx, 1)?;
    Runtime::global().execute_now_or_later::<_, _, String>(&mut cx, async move {
        host.complete_actor_operation(&bytes)
            .await
            .map_err(|e| refused(e, "the actor operation's result was not taken"))
    })
}

/// The actor state a call reads or writes: the three arguments after the
/// handle are the actor type, its key and the operation's execution id.
fn state_scope(cx: &mut FunctionContext) -> NeonResult<StateScope> {
    let actor_name = cx.argument::<JsString>(1)?.value(cx);
    let key = cx.argument::<JsString>(2)?.value(cx);
    let execution_id = cx.argument::<JsString>(3)?.value(cx);
    Ok(StateScope::new(actor_name, key, execution_id))
}

/// The operation a state write is made by, from optional argument `index`;
/// empty when it is not given, as outside an operation.
fn operation_arg(cx: &mut FunctionContext, index: usize) -> NeonResult<String> {
    match cx.argument_opt(index) {
        Some(v) if v.is_a::<JsString, _>(cx) => {
            Ok(v.downcast_or_throw::<JsString, _>(cx)?.value(cx))
        }
        _ => Ok(String::new()),
    }
}

/// One key of an actor's state, as JavaScript receives it.
struct StateValueJs {
    value: Vec<u8>,
    version: String,
}

impl IntoJs for StateValueJs {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        let object = cx.empty_object();
        let value = JsBuffer::from_slice(cx, &self.value)?;
        object.set(cx, "value", value)?;
        let version = cx.string(self.version);
        object.set(cx, "version", version)?;
        Ok(object.upcast())
    }
}

/// `hostGetActorState(host, actorName, key, executionId, stateKey): Promise<{ value: Buffer, version: string } | null>`
///
/// `null` when the key is not set.
pub fn host_get_actor_state(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = host_arg(&mut cx, 0)?;
    let scope = state_scope(&mut cx)?;
    let state_key = cx.argument::<JsString>(4)?.value(&mut cx);
    Runtime::global().execute::<_, _, String>(&mut cx, async move {
        let value = host
            .get_actor_state(&scope, &state_key)
            .await
            .map_err(|e| tagged(&e, "reading actor state"))?;
        Ok(value.map(|value| StateValueJs {
            value: value.value,
            version: value.version,
        }))
    })
}

/// `hostSetActorState(host, actorName, key, executionId, stateKey, value: Uint8Array, expectedVersion?: string, operationId?: string): Promise<string>`
///
/// Resolves the key's new version. With `expectedVersion`, the write is
/// refused unless the stored version is that one. `operationId` names the
/// operation making the write: the engine refuses a write from an operation
/// it is no longer running on the instance.
pub fn host_set_actor_state(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = host_arg(&mut cx, 0)?;
    let operation_id = operation_arg(&mut cx, 7)?;
    let scope = state_scope(&mut cx)?.with_operation_id(operation_id);
    let state_key = cx.argument::<JsString>(4)?.value(&mut cx);
    let value = bytes_arg(&mut cx, 5)?;
    let expected_version = match cx.argument_opt(6) {
        Some(v) if v.is_a::<JsString, _>(&mut cx) => {
            Some(v.downcast_or_throw::<JsString, _>(&mut cx)?.value(&mut cx))
        }
        _ => None,
    };
    Runtime::global().execute::<_, _, String>(&mut cx, async move {
        host.set_actor_state(&scope, &state_key, value, expected_version.as_deref())
            .await
            .map_err(|e| tagged(&e, "writing actor state"))
    })
}

/// `hostDeleteActorState(host, actorName, key, executionId, stateKey, operationId?: string): Promise<boolean>`
///
/// Resolves whether the key was set. `operationId` as for
/// `hostSetActorState`.
pub fn host_delete_actor_state(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = host_arg(&mut cx, 0)?;
    let operation_id = operation_arg(&mut cx, 5)?;
    let scope = state_scope(&mut cx)?.with_operation_id(operation_id);
    let state_key = cx.argument::<JsString>(4)?.value(&mut cx);
    Runtime::global().execute::<_, _, String>(&mut cx, async move {
        host.delete_actor_state(&scope, &state_key)
            .await
            .map_err(|e| tagged(&e, "deleting actor state"))
    })
}

/// `hostActorStateKeys(host, actorName, key, executionId, prefix: string): Promise<string[]>`
pub fn host_actor_state_keys(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = host_arg(&mut cx, 0)?;
    let scope = state_scope(&mut cx)?;
    let prefix = cx.argument::<JsString>(4)?.value(&mut cx);
    Runtime::global().execute::<_, _, String>(&mut cx, async move {
        host.actor_state_keys(&scope, &prefix)
            .await
            .map_err(|e| tagged(&e, "listing actor state keys"))
    })
}

/// `hostShutdown(host): Promise<void>`
///
/// Stops the worker: it stops claiming work, gives the work running its
/// shutdown grace to finish, hands back the activations still unanswered,
/// closes its sessions and deregisters. Pulls then resolve `null`. A second
/// call resolves at once.
pub fn host_shutdown(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let host = host_arg(&mut cx, 0)?;
    Runtime::global().execute::<_, _, String>(&mut cx, async move {
        host.shutdown().await;
        Ok(())
    })
}

/// `hostWireMetrics(host) -> string`
///
/// The worker's measurements so far, as JSON: per gRPC method its calls,
/// status errors by code, transport errors, retries and latency, and the
/// activations and tasks it ran.
pub fn host_wire_metrics(mut cx: FunctionContext) -> JsResult<JsString> {
    let host = host_arg(&mut cx, 0)?;
    match serde_json::to_string(&host.wire_metrics()) {
        Ok(json) => Ok(cx.string(json)),
        Err(e) => cx.throw_error(format!("the measurements did not encode: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_configuration_maps_every_option_onto_the_host() {
        let config: ConfigJson = serde_json::from_str(
            r#"{
                "serverUrl": "http://localhost:50051",
                "taskQueue": "orders",
                "namespace": "shop",
                "identity": "worker-1",
                "apiKey": "key",
                "organizationId": "org",
                "versionId": "v7",
                "maxConcurrentWorkflows": 3,
                "maxConcurrentTasks": 4,
                "maxConcurrentActorOperations": 5,
                "workflowPollers": 6,
                "taskPollers": 7,
                "actorPollers": 8,
                "heartbeatIntervalMs": 1500,
                "maxSessions": 9,
                "shutdownGraceMs": 2500,
                "maxLiveRuns": 7,
                "pressureLimits": { "maxLoopDelayMs": 250, "maxMemoryBytes": 1000, "maxCpu": 0.5 },
                "sdkName": "typescript",
                "sdkVersion": "1.2.3"
            }"#,
        )
        .unwrap();
        let config = config.into_host_config().unwrap();
        assert_eq!(config.connection.url, "http://localhost:50051");
        assert_eq!(config.task_queue, "orders");
        assert_eq!(config.connection.namespace, "shop");
        assert_eq!(config.identity, "worker-1");
        assert_eq!(config.connection.api_key.as_deref(), Some("key"));
        assert_eq!(config.connection.organization_id.as_deref(), Some("org"));
        assert_eq!(config.version_id.as_deref(), Some("v7"));
        assert!(config.connection.tls.is_none());
        assert_eq!(
            (
                config.max_concurrent_workflows,
                config.max_concurrent_tasks,
                config.max_concurrent_actor_operations
            ),
            (3, 4, 5)
        );
        assert_eq!(
            (
                config.workflow_pollers,
                config.task_pollers,
                config.actor_pollers
            ),
            (6, 7, 8)
        );
        assert_eq!(config.heartbeat_interval, Duration::from_millis(1500));
        assert_eq!(config.max_sessions, 9);
        assert_eq!(config.shutdown_grace, Duration::from_millis(2500));
        assert_eq!(config.max_live_runs, 7);
        assert_eq!(
            config.pressure_limits,
            PressureLimits::new()
                .with_max_loop_delay(Duration::from_millis(250))
                .with_max_memory_bytes(1000)
                .with_max_cpu(0.5)
        );
        assert!(config.kernel_holds_live_runs);
        assert_eq!(
            (config.sdk_name.as_str(), config.sdk_version.as_str()),
            ("typescript", "1.2.3")
        );
    }

    #[test]
    fn the_transport_is_poll_unless_stream_is_asked_for() {
        let with = |transport: &str| {
            let config: ConfigJson = serde_json::from_str(&format!(
                r#"{{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n"{transport} }}"#
            ))
            .unwrap();
            config.into_host_config()
        };
        assert_eq!(
            with("").unwrap().transport,
            orcher_sdk_core::Transport::Poll
        );
        assert_eq!(
            with(r#", "transport": "poll""#).unwrap().transport,
            orcher_sdk_core::Transport::Poll
        );
        assert_eq!(
            with(r#", "transport": "stream""#).unwrap().transport,
            orcher_sdk_core::Transport::Stream
        );
        let error = with(r#", "transport": "grpc""#).unwrap_err();
        assert!(error.starts_with("[INVALID_ARGUMENT]"), "{error}");
    }

    #[test]
    fn unset_options_keep_the_host_defaults() {
        let config: ConfigJson = serde_json::from_str(
            r#"{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n", "versionId": " " }"#,
        )
        .unwrap();
        let config = config.into_host_config().unwrap();
        let defaults = HostConfig::new("http://x:1", "q");
        assert_eq!(
            config.max_concurrent_workflows,
            defaults.max_concurrent_workflows
        );
        assert_eq!(config.task_pollers, defaults.task_pollers);
        assert_eq!(config.shutdown_grace, defaults.shutdown_grace);
        assert!(config.identity.starts_with("orcher-worker-"));
        // A blank release is no release.
        assert!(config.version_id.is_none());
    }

    /// The worker reports that its workflow failures carry the mark the
    /// workflow code raised.
    #[test]
    fn the_worker_reports_meaningful_workflow_failure_marks() {
        let config: ConfigJson = serde_json::from_str(
            r#"{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n" }"#,
        )
        .unwrap();
        assert_eq!(
            config.into_host_config().unwrap().protocol_version,
            orcher_sdk_core::worker_protocol::WORKFLOW_FAILURE_RETRYABILITY
        );
    }

    #[test]
    fn an_empty_tls_object_means_tls_on_the_system_trust_store() {
        let config: ConfigJson = serde_json::from_str(
            r#"{ "serverUrl": "https://x:1", "taskQueue": "q", "namespace": "n", "tls": {} }"#,
        )
        .unwrap();
        let tls = config
            .into_host_config()
            .unwrap()
            .connection
            .tls
            .expect("tls");
        assert!(tls.ca_cert.is_none() && tls.client_cert.is_none());
    }

    #[test]
    fn turning_certificate_verification_off_is_refused() {
        let config: ConfigJson = serde_json::from_str(
            r#"{ "serverUrl": "https://x:1", "taskQueue": "q", "namespace": "n",
                 "tls": { "rejectUnauthorized": false } }"#,
        )
        .unwrap();
        let error = config.into_host_config().unwrap_err();
        assert!(error.starts_with("[INVALID_ARGUMENT]"), "{error}");
    }

    /// 32 bytes of `byte`, as the base64 the configuration carries.
    fn key(byte: u8) -> String {
        use base64::{engine::general_purpose::STANDARD, Engine};
        STANDARD.encode([byte; 32])
    }

    #[test]
    fn without_payload_options_the_connection_has_no_seal() {
        let config: ConfigJson = serde_json::from_str(
            r#"{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n" }"#,
        )
        .unwrap();
        let config = config.into_host_config().unwrap();
        assert!(config.connection.payload_seal.is_none());
    }

    #[test]
    fn encryption_and_compression_seal_the_connection() {
        let config: ConfigJson = serde_json::from_str(&format!(
            r#"{{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n",
                  "compression": "gzip",
                  "encryption": {{ "key": "{}", "keyId": "k2",
                                   "decryptionKeys": {{ "k1": "{}" }} }} }}"#,
            key(2),
            key(1),
        ))
        .unwrap();
        let seal = config
            .into_host_config()
            .unwrap()
            .connection
            .payload_seal
            .expect("a seal");
        let stored = seal.seal(br#"{"card":"4242"}"#).unwrap();
        let envelope: serde_json::Value = serde_json::from_slice(&stored).unwrap();
        assert_eq!(envelope["metadata"]["encryption-key-id"], "k2");
        assert!(!String::from_utf8_lossy(&stored).contains("4242"));
        assert_eq!(
            seal.open(&stored).unwrap(),
            Some(br#"{"card":"4242"}"#.to_vec())
        );
    }

    #[test]
    fn compression_alone_seals_the_connection() {
        let config: ConfigJson = serde_json::from_str(
            r#"{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n",
                 "compression": "gzip" }"#,
        )
        .unwrap();
        let config = config.into_host_config().unwrap();
        assert!(config.connection.payload_seal.is_some());
    }

    #[test]
    fn an_encryption_key_of_the_wrong_length_is_refused() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let config: ConfigJson = serde_json::from_str(&format!(
            r#"{{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n",
                  "encryption": {{ "key": "{}" }} }}"#,
            STANDARD.encode([9u8; 16]),
        ))
        .unwrap();
        let error = config.into_host_config().unwrap_err();
        assert!(error.starts_with("[INVALID_ARGUMENT]"), "{error}");
        assert!(error.contains("exactly 32 bytes"), "{error}");
    }

    #[test]
    fn an_unknown_compression_is_refused() {
        let config: ConfigJson = serde_json::from_str(
            r#"{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n",
                 "compression": "brotli" }"#,
        )
        .unwrap();
        let error = config.into_host_config().unwrap_err();
        assert!(error.starts_with("[INVALID_ARGUMENT]"), "{error}");
    }

    #[test]
    fn the_configuration_does_not_print_its_keys() {
        let secret = key(0x5A);
        let config: ConfigJson = serde_json::from_str(&format!(
            r#"{{ "serverUrl": "http://x:1", "taskQueue": "q", "namespace": "n",
                  "encryption": {{ "key": "{secret}", "decryptionKeys": {{ "old": "{secret}" }} }} }}"#,
        ))
        .unwrap();
        assert!(!format!("{config:?}").contains(&secret));
        let config = config.into_host_config().unwrap();
        let printed = format!("{:?}", config.connection);
        assert!(!printed.contains(&secret) && !printed.contains("90, 90"));
    }

    #[test]
    fn registrations_carry_actor_handlers_with_their_modes() {
        let registrations: RegistrationsJson = serde_json::from_str(
            r#"{ "workflowTypes": ["wf"], "taskTypes": ["t"],
                 "actorHandlers": [
                   { "actorName": "Cart", "operation": "add" },
                   { "actorName": "Cart", "operation": "total", "shared": true }
                 ] }"#,
        )
        .unwrap();
        let registrations = registrations.into_registrations();
        assert_eq!(registrations.workflow_types, ["wf"]);
        assert_eq!(registrations.task_types, ["t"]);
        assert_eq!(registrations.actor_types, ["Cart"]);
        assert_eq!(
            registrations.actor_handlers,
            [
                ActorHandler::exclusive("Cart", "add"),
                ActorHandler::shared("Cart", "total")
            ]
        );
    }
}
