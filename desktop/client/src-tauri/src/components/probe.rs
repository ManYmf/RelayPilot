use parking_lot::Mutex;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

type Read<T> = Arc<OnceCell<(Instant, T)>>;

pub(super) struct Probe<T> {
    current: Mutex<Option<Read<T>>>,
}

impl<T: Clone + Send + Sync> Probe<T> {
    pub(super) const fn new() -> Self {
        Self {
            current: Mutex::new(None),
        }
    }

    pub(super) fn invalidate(&self) {
        // Detach any in-flight inspection. Its completion cannot repopulate a newer snapshot.
        self.current.lock().take();
    }

    pub(super) async fn read<F: Future<Output = T> + Send>(
        &self,
        reuse: impl FnOnce(&T, Duration) -> bool + Send,
        run: impl FnOnce() -> F + Send,
    ) -> T {
        let cell = {
            let mut current = self.current.lock();
            if let Some((finished, value)) = current.as_ref().and_then(|cell| cell.get())
                && !reuse(value, finished.elapsed())
            {
                *current = None;
            }
            Arc::clone(current.get_or_insert_with(Default::default))
        };
        let (_, value) = cell
            .get_or_init(|| async {
                let value = run().await;
                (Instant::now(), value)
            })
            .await;
        value.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn overlapping_reads_share_one_scan_but_a_new_refresh_rescans() {
        let probe = Probe::new();
        let calls = AtomicUsize::new(0);
        let scan = || async {
            calls.fetch_add(1, Ordering::Relaxed);
            tokio::task::yield_now().await;
            calls.load(Ordering::Relaxed)
        };
        let fresh = || probe.read(|_, _| false, scan);
        let pair = tokio::join!(fresh(), fresh());
        assert_eq!(pair, (1, 1));
        assert_eq!(probe.read(|_, age| age < Duration::from_secs(5), scan).await, 1);
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert_eq!(fresh().await, 2);
    }

    #[tokio::test]
    async fn an_old_completion_cannot_replace_a_post_install_scan() {
        let probe = Probe::new();
        let read = |value| probe.read(|_, _| true, move || async move { value });
        let old = probe.read(
            |_, _| true,
            || async {
                tokio::task::yield_now().await;
                1
            },
        );
        let pair = tokio::join!(biased; old, async {
            probe.invalidate();
            read(2).await
        });
        assert_eq!(pair, (1, 2));
        assert_eq!(read(3).await, 2);
    }
}
