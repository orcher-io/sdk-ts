//! Bridge between async Rust (Tokio) and JavaScript promises.
//!
//! Holds the process-wide Tokio runtime, turns Rust futures into JavaScript promises, and
//! converts values between JavaScript and `serde_json`.
//!
//! ```text
//! JavaScript Promise
//!     ↓
//! Neon JsPromise
//!     ↓
//! Runtime::execute() → spawns task on Tokio runtime
//!     ↓
//! Rust Future (async fn)
//!     ↓
//! Result → Channel → resolve/reject Promise
//! ```
//!
//! # Usage
//!
//! ```ignore
//! use neon::prelude::*;
//! use crate::runtime::Runtime;
//!
//! fn server_version(mut cx: FunctionContext) -> JsResult<JsPromise> {
//!     Runtime::global().execute::<_, _, String>(&mut cx, async move {
//!         // Any async work; an `Err(String)` rejects the promise.
//!         Ok("1.0.0".to_string())
//!     })
//! }
//! ```

use neon::prelude::*;
use neon::types::{Deferred, JsPromise};
use once_cell::sync::Lazy;
use std::future::Future;
use std::sync::Arc;
use std::task::{Context as TaskCx, Poll, Waker};
use tokio::runtime::Runtime as TokioRuntime;

/// The process-wide Tokio runtime.
///
/// Every async operation in the binding runs on it: a multi-threaded scheduler with four
/// worker threads named `orcher-neon-worker`.
static GLOBAL_RUNTIME: Lazy<Arc<TokioRuntime>> = Lazy::new(|| {
    Arc::new(
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .thread_name("orcher-neon-worker")
            .enable_all()
            .build()
            .expect("Failed to create Tokio runtime"),
    )
});

/// Handle to the global runtime, used to run futures from Neon functions.
pub struct Runtime {
    runtime: Arc<TokioRuntime>,
}

impl Runtime {
    /// A handle to the global runtime.
    pub fn global() -> Self {
        Self {
            runtime: GLOBAL_RUNTIME.clone(),
        }
    }

    /// Run a future on the Tokio runtime and return a JavaScript promise for its result.
    ///
    /// The future runs off the JavaScript thread. When it completes, the result is sent
    /// back to the JavaScript thread through a Neon channel: `Ok` resolves the promise with
    /// the value converted by `IntoJs`, and `Err` rejects it with an `Error` whose message
    /// is the error string.
    ///
    /// # Type Parameters
    ///
    /// - `F`: The future type (must be `Send + 'static`)
    /// - `T`: The success type (must implement `IntoJs`)
    /// - `E`: The error type (must implement `Into<String>`)
    ///
    /// # Example
    ///
    /// ```ignore
    /// let promise = runtime.execute(&mut cx, async {
    ///     let result = some_async_operation().await?;
    ///     Ok(result)
    /// })?;
    /// ```
    pub fn execute<'a, F, T, E>(
        &self,
        cx: &mut FunctionContext<'a>,
        future: F,
    ) -> JsResult<'a, JsPromise>
    where
        F: Future<Output = Result<T, E>> + Send + 'static,
        T: IntoJs + Send + 'static,
        E: Into<String> + Send + 'static,
    {
        let (deferred, promise) = cx.promise();
        let channel = cx.channel();
        self.runtime.spawn(async move {
            let result = future.await;
            channel.send(move |mut cx| {
                settle(&mut cx, deferred, result);
                Ok(())
            });
        });
        Ok(promise)
    }

    /// Like [`execute`](Self::execute), but settles the promise at once when
    /// the future is already done.
    ///
    /// For the worker host's calls: an answer or an outcome is a send on a
    /// channel with room, and under load the next piece of work is usually
    /// already waiting, so most are done on their first poll. Handing those to
    /// the runtime costs a task on it and a wakeup of the JavaScript thread
    /// each. The future is polled once here, inside the runtime, and spawned
    /// only when it has to wait.
    pub fn execute_now_or_later<'a, F, T, E>(
        &self,
        cx: &mut FunctionContext<'a>,
        future: F,
    ) -> JsResult<'a, JsPromise>
    where
        F: Future<Output = Result<T, E>> + Send + 'static,
        T: IntoJs + Send + 'static,
        E: Into<String> + Send + 'static,
    {
        let mut future = Box::pin(future);
        let first = {
            let _runtime = self.runtime.enter();
            future.as_mut().poll(&mut TaskCx::from_waker(Waker::noop()))
        };
        match first {
            Poll::Ready(result) => {
                let (deferred, promise) = cx.promise();
                settle(cx, deferred, result);
                Ok(promise)
            }
            Poll::Pending => self.execute(cx, future),
        }
    }
}

/// Settles `deferred` with a future's result: `Ok` resolves it with the value
/// converted by `IntoJs` (or rejects it with what the conversion threw), and
/// `Err` rejects it with an `Error` whose message is the error string.
fn settle<'a, C, T, E>(cx: &mut C, deferred: Deferred, result: Result<T, E>)
where
    C: Context<'a>,
    T: IntoJs,
    E: Into<String>,
{
    let settled = match result {
        Ok(value) => cx.try_catch(|cx| value.into_js(cx)),
        Err(error) => {
            let message: String = error.into();
            cx.try_catch(|cx| cx.throw_error::<_, Handle<JsValue>>(message))
        }
    };
    match settled {
        Ok(value) => deferred.resolve(cx, value),
        Err(error) => deferred.reject(cx, error),
    }
}

/// Conversion of an async operation's success value into a JavaScript value.
///
/// `Runtime::execute` uses it to resolve the promise.
pub trait IntoJs {
    /// Convert this value into a JavaScript value.
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue>;
}

impl IntoJs for () {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.undefined().upcast())
    }
}

impl IntoJs for String {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.string(self).upcast())
    }
}

impl IntoJs for &str {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.string(self).upcast())
    }
}

impl IntoJs for bool {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.boolean(self).upcast())
    }
}

impl IntoJs for i32 {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.number(self).upcast())
    }
}

// 64-bit integers become JavaScript numbers, which are exact only up to 2^53.
impl IntoJs for i64 {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.number(self as f64).upcast())
    }
}

impl IntoJs for u32 {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.number(self).upcast())
    }
}

impl IntoJs for u64 {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.number(self as f64).upcast())
    }
}

impl IntoJs for f64 {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        Ok(cx.number(self).upcast())
    }
}

/// `None` becomes `null`.
impl<T: IntoJs> IntoJs for Option<T> {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        match self {
            Some(value) => value.into_js(cx),
            None => Ok(cx.null().upcast()),
        }
    }
}

impl<T: IntoJs> IntoJs for Vec<T> {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        let array = cx.empty_array();
        for (i, item) in self.into_iter().enumerate() {
            let js_item = item.into_js(cx)?;
            array.set(cx, i as u32, js_item)?;
        }
        Ok(array.upcast())
    }
}

/// Implement `IntoJs` for an opaque handle type by boxing it in a `JsBox`.
///
/// The second argument is not used.
#[macro_export]
macro_rules! impl_into_js_for_handle {
    ($handle_type:ty, $js_type:ty) => {
        impl IntoJs for $handle_type {
            fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
                Ok(cx.boxed(self).upcast::<JsValue>())
            }
        }
    };
}

/// Converts JSON to the equivalent plain JavaScript value.
impl IntoJs for serde_json::Value {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        json_value_to_js(cx, self)
    }
}

/// Convert a `serde_json::Value` to a JavaScript value.
///
/// Numbers become JavaScript numbers, so integers beyond 2^53 lose precision.
fn json_value_to_js<'a, C: Context<'a>>(
    cx: &mut C,
    value: serde_json::Value,
) -> JsResult<'a, JsValue> {
    match value {
        serde_json::Value::Null => Ok(cx.null().upcast()),
        serde_json::Value::Bool(b) => Ok(cx.boolean(b).upcast()),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(cx.number(i as f64).upcast())
            } else if let Some(u) = n.as_u64() {
                Ok(cx.number(u as f64).upcast())
            } else if let Some(f) = n.as_f64() {
                Ok(cx.number(f).upcast())
            } else {
                cx.throw_error("Invalid JSON number")
            }
        }
        serde_json::Value::String(s) => Ok(cx.string(s).upcast()),
        serde_json::Value::Array(arr) => {
            let js_array = cx.empty_array();
            for (i, item) in arr.into_iter().enumerate() {
                let js_item = json_value_to_js(cx, item)?;
                js_array.set(cx, i as u32, js_item)?;
            }
            Ok(js_array.upcast())
        }
        serde_json::Value::Object(obj) => {
            let js_object = cx.empty_object();
            for (key, value) in obj.into_iter() {
                let js_value = json_value_to_js(cx, value)?;
                js_object.set(cx, key.as_str(), js_value)?;
            }
            Ok(js_object.upcast())
        }
    }
}

/// Returns bytes to JavaScript as a Node.js `Buffer`, which is a `Uint8Array`.
impl IntoJs for Vec<u8> {
    fn into_js<'a, C: Context<'a>>(self, cx: &mut C) -> JsResult<'a, JsValue> {
        let buf = JsBuffer::from_slice(cx, &self)?;
        Ok(buf.upcast())
    }
}
