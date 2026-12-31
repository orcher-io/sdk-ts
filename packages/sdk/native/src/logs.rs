//! The core's log lines, handed to the worker's logger.
//!
//! The worker host and the SDK core log with `tracing`. Their lines are sent
//! to the JavaScript function given to [`forward_core_logs`], on the event
//! loop, so they appear wherever the application sends its logs, as Go's,
//! Java's and Python's workers do.
//!
//! Only lines from Orcher's own crates are sent, and of those only what
//! [`set_core_log_level`] lets through: warnings and errors unless debug
//! lines are asked for. With `RUST_LOG` set, the lines it selects are also
//! written to stderr as they were before, for debugging the native side.

use neon::prelude::*;
use once_cell::sync::Lazy;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::ThreadId;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Metadata, Subscriber};
use tracing_subscriber::layer::{Context as LayerContext, Layer};

/// The least severe level sent: 1 error, 2 warn, 3 info, 4 debug, 5 trace.
static LEVEL: AtomicU8 = AtomicU8::new(2);

/// Lines sent and not yet written. Past this many, new lines are dropped
/// rather than held: an event loop that is too busy to write them must not
/// grow memory.
const PENDING_AT_MOST: usize = 4096;

static PENDING: AtomicUsize = AtomicUsize::new(0);

/// Where lines go: a JavaScript thread's event loop, and the function there
/// that writes them.
struct Sink {
    thread: ThreadId,
    channel: Channel,
    write: Arc<Root<JsFunction>>,
}

/// One sink for each JavaScript thread that asked for the lines, the latest
/// last. Lines go to the latest whose thread still runs: a thread that has
/// ended (a `worker_threads` worker, say) is dropped at the first line it
/// cannot take, and the lines go back to the one before it.
static SINKS: Lazy<Mutex<Vec<Sink>>> = Lazy::new(|| Mutex::new(Vec::new()));

fn number(level: &Level) -> u8 {
    match *level {
        Level::ERROR => 1,
        Level::WARN => 2,
        Level::INFO => 3,
        Level::DEBUG => 4,
        Level::TRACE => 5,
    }
}

fn sent(metadata: &Metadata<'_>) -> bool {
    metadata.target().starts_with("orcher")
        && number(metadata.level()) <= LEVEL.load(Ordering::Relaxed)
}

/// The layer that sends the core's lines to JavaScript, filtered on its own:
/// a filter of a plain layer would hold back every other layer's lines too.
/// The level can change while the process runs, so it is asked at each line.
pub(crate) fn to_javascript<S>() -> impl Layer<S>
where
    S: Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    ToJavaScript.with_filter(Sent)
}

struct ToJavaScript;

/// The filter of [`ToJavaScript`]: the lines [`sent`] lets through.
struct Sent;

impl<S> tracing_subscriber::layer::Filter<S> for Sent {
    fn enabled(&self, metadata: &Metadata<'_>, _ctx: &LayerContext<'_, S>) -> bool {
        sent(metadata)
    }

    fn callsite_enabled(
        &self,
        _metadata: &'static Metadata<'static>,
    ) -> tracing::subscriber::Interest {
        tracing::subscriber::Interest::sometimes()
    }
}

impl<S: Subscriber> Layer<S> for ToJavaScript {
    fn on_event(&self, event: &Event<'_>, _ctx: LayerContext<'_, S>) {
        let metadata = event.metadata();
        if !sent(metadata) {
            return;
        }
        let mut sinks = SINKS.lock().unwrap_or_else(|e| e.into_inner());
        if sinks.is_empty() {
            return;
        }
        if PENDING.fetch_add(1, Ordering::Relaxed) >= PENDING_AT_MOST {
            PENDING.fetch_sub(1, Ordering::Relaxed);
            return;
        }
        let mut text = Text::default();
        event.record(&mut text);
        let line = Line {
            level: number(metadata.level()),
            target: metadata.target().to_string(),
            text: text.finish(),
        };
        while let Some(sink) = sinks.last() {
            // `send` panics, on the core's own thread, when the JavaScript
            // thread has ended; `try_send` says so instead.
            if sink
                .channel
                .try_send(line.writer(Arc::clone(&sink.write)))
                .is_ok()
            {
                return;
            }
            sinks.pop();
        }
        PENDING.fetch_sub(1, Ordering::Relaxed);
    }
}

/// One of the core's lines, on its way to JavaScript.
struct Line {
    level: u8,
    target: String,
    text: String,
}

impl Line {
    /// What writes this line with `write` on the event loop.
    fn writer(
        &self,
        write: Arc<Root<JsFunction>>,
    ) -> impl FnOnce(neon::context::Cx) -> NeonResult<()> + Send + 'static {
        let (level, target, text) = (self.level, self.target.clone(), self.text.clone());
        move |mut cx| {
            PENDING.fetch_sub(1, Ordering::Relaxed);
            let write = write.to_inner(&mut cx);
            let this = cx.undefined();
            let args = [
                cx.number(level).upcast::<JsValue>(),
                cx.string(target).upcast(),
                cx.string(text).upcast(),
            ];
            // A logger that throws loses its line, not the process: the
            // exception is caught here, or it would end the process.
            let _ = cx.try_catch(|cx| write.call(cx, this, args));
            Ok(())
        }
    }
}

/// An event's message, then its other fields as `name=value`.
#[derive(Default)]
struct Text {
    message: String,
    fields: Vec<String>,
}

impl Text {
    fn finish(self) -> String {
        if self.fields.is_empty() {
            self.message
        } else {
            format!("{} {}", self.message, self.fields.join(" "))
        }
    }
}

impl Visit for Text {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = value.to_string();
        } else {
            self.fields.push(format!("{}={}", field.name(), value));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = format!("{value:?}");
        } else {
            self.fields.push(format!("{}={:?}", field.name(), value));
        }
    }
}

/// `setCoreLogLevel(level)`: send the core's lines from `level` up: 1 error,
/// 2 warn, 3 info, 4 debug, 5 trace.
pub fn set_core_log_level(mut cx: FunctionContext) -> JsResult<JsUndefined> {
    let level = cx.argument::<JsNumber>(0)?.value(&mut cx);
    LEVEL.store((level as u8).clamp(1, 5), Ordering::Relaxed);
    Ok(cx.undefined())
}

/// `forwardCoreLogs(write)`: call `write(level, target, text)` on the event
/// loop for each of the core's lines from now on, in place of any function
/// given before. The lines do not keep the process alive.
pub fn forward_core_logs(mut cx: FunctionContext) -> JsResult<JsUndefined> {
    let write = cx.argument::<JsFunction>(0)?.root(&mut cx);
    let mut channel = cx.channel();
    channel.unref(&mut cx);
    let thread = std::thread::current().id();
    let mut sinks = SINKS.lock().unwrap_or_else(|e| e.into_inner());
    sinks.retain(|sink| sink.thread != thread);
    sinks.push(Sink {
        thread,
        channel,
        write: Arc::new(write),
    });
    Ok(cx.undefined())
}

/// `logCoreLine(level, text)`: log `text` at `level` (1 error to 5 trace) as
/// the core would, under the target `orcher_sdk_ts`. For the SDK's own tests
/// of where the core's lines go; not part of the SDK's API.
pub fn log_core_line(mut cx: FunctionContext) -> JsResult<JsUndefined> {
    let level = cx.argument::<JsNumber>(0)?.value(&mut cx) as u8;
    let text = cx.argument::<JsString>(1)?.value(&mut cx);
    match level {
        1 => tracing::error!(target: "orcher_sdk_ts", "{text}"),
        2 => tracing::warn!(target: "orcher_sdk_ts", "{text}"),
        3 => tracing::info!(target: "orcher_sdk_ts", "{text}"),
        4 => tracing::debug!(target: "orcher_sdk_ts", "{text}"),
        _ => tracing::trace!(target: "orcher_sdk_ts", "{text}"),
    }
    Ok(cx.undefined())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing_subscriber::prelude::*;

    /// Records, for each event, its target and whether it would be sent.
    struct Seen(Arc<Mutex<Vec<(String, bool)>>>);

    impl<S: Subscriber> Layer<S> for Seen {
        fn on_event(&self, event: &Event<'_>, _ctx: LayerContext<'_, S>) {
            let metadata = event.metadata();
            self.0
                .lock()
                .unwrap()
                .push((metadata.target().to_string(), sent(metadata)));
        }
    }

    #[test]
    fn only_orcher_lines_at_or_above_the_level_are_sent() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::registry().with(Seen(Arc::clone(&seen)));
        tracing::subscriber::with_default(subscriber, || {
            LEVEL.store(2, Ordering::Relaxed);
            tracing::warn!(target: "orcher_sdk_core::worker", "loud");
            tracing::info!(target: "orcher_sdk_core::worker", "quiet");
            tracing::error!(target: "h2::proto", "not ours");
            LEVEL.store(4, Ordering::Relaxed);
            tracing::debug!(target: "orcher_sdk_host::session", "asked for");
            LEVEL.store(2, Ordering::Relaxed);
        });
        let sent: Vec<bool> = seen.lock().unwrap().iter().map(|(_, sent)| *sent).collect();
        assert_eq!(sent, [true, false, false, true]);
    }
}
