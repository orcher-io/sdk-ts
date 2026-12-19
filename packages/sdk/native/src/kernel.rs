//! The kernel protocol (`orcher.kernel.v1`) for checking recorded activations
//! without an engine, as the worker host runs them on a live worker:
//!
//! - `kernelResolve`: a recorded activation, resolved by the kernel into the
//!   `RunActivation` the host hands TypeScript.
//! - `kernelExecutionResult`: TypeScript's `RunActivationResult`, as the
//!   result the workflow driver checks and sends.
//! - `kernelCheck`: TypeScript's `RunActivationResult`, checked against the
//!   history the recorded activation carried.
//! - `kernelCarriesWholeJournal`: whether a recorded activation is a history
//!   a replay can start from.
//!
//! `contract/replay-check.ts` uses them to replay a recorded corpus against
//! committed expected results, and `replayHistories` (`@orcher/sdk/testing`)
//! to replay exported runs against changed workflow code. Messages cross as their protobuf encoding;
//! results as JSON.

use neon::prelude::*;
use neon::types::buffer::TypedArray;

use orcher_sdk_core::kernel::encoded;

/// `kernelResolve(pollResponse: Buffer, namespace: string): Buffer`
///
/// A recorded activation (an encoded `orcher.v1.PollWorkflowExecutionResponse`)
/// resolved by the kernel, as an encoded `orcher.kernel.v1.RunActivation`.
pub fn kernel_resolve(mut cx: FunctionContext) -> JsResult<JsBuffer> {
    let bytes = cx.argument::<JsBuffer>(0)?.as_slice(&cx).to_vec();
    let namespace = cx.argument::<JsString>(1)?.value(&mut cx);
    match encoded::resolve_recorded(&bytes, &namespace) {
        Ok(activation) => JsBuffer::from_slice(&mut cx, &activation),
        Err(e) => cx.throw_error(e.to_string()),
    }
}

/// `kernelExecutionResult(runId: string, result: Buffer): string`
///
/// An encoded `orcher.kernel.v1.RunActivationResult`, as the JSON of the
/// result the workflow driver checks and sends. Throws when the kernel refuses
/// it (a protocol error).
pub fn kernel_execution_result(mut cx: FunctionContext) -> JsResult<JsString> {
    let run_id = cx.argument::<JsString>(0)?.value(&mut cx);
    let bytes = cx.argument::<JsBuffer>(1)?.as_slice(&cx).to_vec();
    let result = match encoded::execution_result(&run_id, &bytes) {
        Ok(result) => result,
        Err(e) => return cx.throw_error(e.to_string()),
    };
    match serde_json::to_string(&result) {
        Ok(json) => Ok(cx.string(json)),
        Err(e) => cx.throw_error(e.to_string()),
    }
}

/// `kernelCheck(pollResponse: Buffer, result: Buffer): string[]`
///
/// The answer to a recorded activation (an encoded
/// `orcher.kernel.v1.RunActivationResult`) checked against the history the
/// activation carried, with the checks a worker runs before it sends
/// anything: each way the code no longer replays that history, described.
/// Empty when it replays. Throws for bytes that are not the messages, or an
/// answer the worker would refuse to send.
pub fn kernel_check(mut cx: FunctionContext) -> JsResult<JsArray> {
    let recorded = cx.argument::<JsBuffer>(0)?.as_slice(&cx).to_vec();
    let answer = cx.argument::<JsBuffer>(1)?.as_slice(&cx).to_vec();
    let violations = match encoded::check_recorded(&recorded, &answer) {
        Ok(violations) => violations,
        Err(e) => return cx.throw_error(e.to_string()),
    };
    let out = cx.empty_array();
    for (i, violation) in violations.iter().enumerate() {
        let text = cx.string(violation.to_string());
        out.set(&mut cx, i as u32, text)?;
    }
    Ok(out)
}

/// `kernelCarriesWholeJournal(pollResponse: Buffer): boolean`
///
/// Whether a recorded activation carries its run's whole journal, rather
/// than only the entries after those its worker held: only a whole one is a
/// history a replay can start from. Throws for bytes that are not a recorded
/// activation.
pub fn kernel_carries_whole_journal(mut cx: FunctionContext) -> JsResult<JsBoolean> {
    let recorded = cx.argument::<JsBuffer>(0)?.as_slice(&cx).to_vec();
    match encoded::carries_whole_journal(&recorded) {
        Ok(whole) => Ok(cx.boolean(whole)),
        Err(e) => cx.throw_error(e.to_string()),
    }
}
