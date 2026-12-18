use std::sync::{Arc, Mutex};

#[cfg(desktop)]
use tauri::{AppHandle, Emitter, Manager};
#[cfg(desktop)]
use tauri_plugin_deep_link::DeepLinkExt;

#[derive(Default)]
struct Inner {
    pending: Vec<String>,
    ready: bool,
}

#[derive(Clone, Default)]
pub struct PendingDeepLinks(Arc<Mutex<Inner>>);

#[derive(Debug, PartialEq, Eq)]
enum Delivery {
    Queued,
    Emit(String),
}

impl PendingDeepLinks {
    fn deliver(&self, url: String) -> Delivery {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if inner.ready {
            Delivery::Emit(url)
        } else {
            inner.pending.push(url);
            Delivery::Queued
        }
    }

    pub fn take(&self) -> Vec<String> {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        inner.ready = true;
        std::mem::take(&mut inner.pending)
    }
}

#[cfg(desktop)]
fn deliver(app: &AppHandle, url: String) {
    if let Delivery::Emit(url) = app.state::<PendingDeepLinks>().deliver(url) {
        if let Err(error) = app.emit("skein-deep-link", serde_json::json!({ "url": url })) {
            tracing::warn!(%error, "failed to emit deep link");
        }
    }
}

#[cfg(desktop)]
pub fn setup(app: &AppHandle) {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    if let Err(error) = app.deep_link().register("skein") {
        tracing::warn!(%error, "failed to register deep link scheme");
    }

    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            deliver(&handle, url.to_string());
        }
    });

    match app.deep_link().get_current() {
        Ok(Some(urls)) => {
            for url in urls {
                deliver(app, url.to_string());
            }
        }
        Ok(None) => {}
        Err(error) => tracing::warn!(%error, "failed to get launch deep links"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queues_until_take_and_preserves_order() {
        let queue = PendingDeepLinks::default();
        assert_eq!(queue.deliver("first".into()), Delivery::Queued);
        assert_eq!(queue.deliver("second".into()), Delivery::Queued);
        assert_eq!(queue.take(), vec!["first", "second"]);
        assert!(queue.take().is_empty());
    }

    #[test]
    fn emits_after_take_even_when_initially_empty() {
        let queue = PendingDeepLinks::default();
        assert!(queue.take().is_empty());
        assert_eq!(queue.deliver("next".into()), Delivery::Emit("next".into()));
        assert!(queue.take().is_empty());
    }
}
