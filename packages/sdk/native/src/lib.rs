//! Neon N-API binding that exposes Orcher SDK Core to the TypeScript SDK.
//!
//! ```text
//! TypeScript (@orcher/sdk)
//!     ↓
//! Neon (this crate, loaded as orcher_core.node)
//!     ↓
//! orcher-sdk-host (the worker)    orcher-sdk-core (the client, payload sealing, the kernel)
//! ```
//!
//! The functions exported in `main` are the whole JavaScript surface of the binding.

// Protocol messages are built with `..Default::default()` even when every
// field is set today: a field added to the protocol then leaves an older
// release of this crate building, sending the field unset.
#![allow(clippy::needless_update)]

use neon::prelude::*;
use once_cell::sync::Lazy;
use std::sync::Mutex;
use tracing_subscriber::{fmt, prelude::*, EnvFilter};

mod client;
mod error;
mod error_code;
mod host;
mod kernel;
mod logs;
mod runtime;
mod seal;
mod types;
mod utils;

/// Whether `initialize` has run in this process.
static INITIALIZED: Lazy<Mutex<bool>> = Lazy::new(|| Mutex::new(false));

/// Set up tracing once per process. Called when the module is loaded.
///
/// The core's lines go to the worker's logger ([`logs`]), warnings and errors
/// unless debug lines are asked for. With `RUST_LOG` set, the lines it
/// selects are also written to stderr, for debugging the native side.
fn initialize() {
    let mut initialized = INITIALIZED.lock().unwrap();
    if *initialized {
        return;
    }

    let stderr = EnvFilter::try_from_default_env().ok().map(|filter| {
        fmt::layer()
            .with_writer(std::io::stderr)
            .with_filter(filter)
    });
    // `try_init` fails if a subscriber is already installed; that is not an error here.
    let _ = tracing_subscriber::registry()
        .with(logs::to_javascript())
        .with(stderr)
        .try_init();

    tracing::debug!("ORCHER Core Native module initialized");
    *initialized = true;
}

/// The version of this crate.
fn version(mut cx: FunctionContext) -> JsResult<JsString> {
    let version = env!("CARGO_PKG_VERSION");
    Ok(cx.string(version))
}

/// The version of the linked orcher-sdk-core.
fn ffi_version(mut cx: FunctionContext) -> JsResult<JsString> {
    Ok(cx.string(orcher_sdk_core::VERSION))
}

/// Always `true`: sdk-core is linked in, so it is reachable whenever the module loads.
fn health_check(mut cx: FunctionContext) -> JsResult<JsBoolean> {
    Ok(cx.boolean(true))
}

/// Always `"direct-bindings"`, the only mode this binding has.
fn get_runtime_mode(mut cx: FunctionContext) -> JsResult<JsString> {
    Ok(cx.string("direct-bindings"))
}

/// Neon entry point: initializes the module and exports its functions to JavaScript.
#[neon::main]
fn main(mut cx: ModuleContext) -> NeonResult<()> {
    initialize();

    cx.export_function("version", version)?;
    cx.export_function("ffiVersion", ffi_version)?;
    cx.export_function("healthCheck", health_check)?;
    cx.export_function("getRuntimeMode", get_runtime_mode)?;

    // Client
    cx.export_function("clientConnect", client::connect)?;
    cx.export_function("clientCall", client::call)?;
    cx.export_function("clientClose", client::close)?;

    // The worker: a binding over the worker host. Work crosses as protobuf.
    cx.export_function("hostStart", host::host_start)?;
    cx.export_function("hostNextActivation", host::host_next_activation)?;
    cx.export_function("hostCompleteActivation", host::host_complete_activation)?;
    cx.export_function("hostCheckpointActivation", host::host_checkpoint_activation)?;
    cx.export_function("hostReleaseRun", host::host_release_run)?;
    cx.export_function("hostReportPressure", host::host_report_pressure)?;
    cx.export_function("hostNextTask", host::host_next_task)?;
    cx.export_function("hostHeartbeat", host::host_heartbeat)?;
    cx.export_function("hostTaskCancelled", host::host_task_cancelled)?;
    cx.export_function("hostCompleteTask", host::host_complete_task)?;
    cx.export_function("hostAppendStream", host::host_append_stream)?;
    cx.export_function("hostNextActorOperation", host::host_next_actor_operation)?;
    cx.export_function(
        "hostCompleteActorOperation",
        host::host_complete_actor_operation,
    )?;
    cx.export_function("hostGetActorState", host::host_get_actor_state)?;
    cx.export_function("hostSetActorState", host::host_set_actor_state)?;
    cx.export_function("hostDeleteActorState", host::host_delete_actor_state)?;
    cx.export_function("hostActorStateKeys", host::host_actor_state_keys)?;
    cx.export_function("hostShutdown", host::host_shutdown)?;
    cx.export_function("hostWireMetrics", host::host_wire_metrics)?;

    // The kernel protocol, for replaying recorded activations without an
    // engine (contract/replay-check.ts).
    cx.export_function("kernelResolve", kernel::kernel_resolve)?;
    cx.export_function("kernelExecutionResult", kernel::kernel_execution_result)?;
    cx.export_function("kernelCheck", kernel::kernel_check)?;
    cx.export_function(
        "kernelCarriesWholeJournal",
        kernel::kernel_carries_whole_journal,
    )?;

    // The core's log lines.
    cx.export_function("setCoreLogLevel", logs::set_core_log_level)?;
    cx.export_function("forwardCoreLogs", logs::forward_core_logs)?;
    cx.export_function("logCoreLine", logs::log_core_line)?;

    tracing::debug!("ORCHER Core Native module loaded successfully");

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_initialization() {
        initialize();
        let initialized = INITIALIZED.lock().unwrap();
        assert!(*initialized);
    }

    #[test]
    fn test_version() {
        let version = env!("CARGO_PKG_VERSION");
        assert!(!version.is_empty());
    }
}
