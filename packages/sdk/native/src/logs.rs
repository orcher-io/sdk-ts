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

/// Where lines go: the event loop, and the function that writes them.
struct Sink {
    channel: Channel,
    write: Arc<Root<JsFunction>>,
}

static SINK: Lazy<Mutex<Option<Sink>>> = Lazy::new(|| Mutex::new(None));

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
        let sink = SINK.lock().unwrap_or_else(|e| e.into_inner());
        let Some(sink) = sink.as_ref() else {
            return;
        };
        if PENDING.fetch_add(1, Ordering::Relaxed) >= PENDING_AT_MOST {
            PENDING.fetch_sub(1, Ordering::Relaxed);
            return;
        }
        let mut text = Text::default();
        event.record(&mut text);
        let (level, target, text) = (
            number(metadata.level()),
            metadata.target().to_string(),
            text.finish(),
        );
        let write = Arc::clone(&sink.write);
        sink.channel.send(move |mut cx| {
            PENDING.fetch_sub(1, Ordering::Relaxed);
            let write = write.to_inner(&mut cx);
            let this = cx.undefined();
            let args = [
                cx.number(level).upcast::<JsValue>(),
                cx.string(target).upcast(),
                cx.string(text).upcast(),
            ];
            // A logger that throws loses its line, not the process.
            let _ = write.call(&mut cx, this, args);
            Ok(())
        });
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
    *SINK.lock().unwrap_or_else(|e| e.into_inner()) = Some(Sink {
        channel,
        write: Arc::new(write),
    });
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
