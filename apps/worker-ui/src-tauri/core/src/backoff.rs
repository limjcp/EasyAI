//! Bounded restart policy (native worker app, Task 4).
//!
//! Design §5.1: restart with backoff, at most five restarts, then `ERROR`.
//! "Five restarts" means five *re*-starts after the initial launch: the
//! supervisor makes up to six spawn attempts in total before it gives up
//! (this is what the Task 4 brief's "ERROR after exactly 5 restarts" pins).

/// Restarts allowed after the initial launch.
pub const DEFAULT_MAX_RESTARTS: u32 = 5;
/// First retry delay; doubles per attempt.
pub const DEFAULT_BACKOFF_BASE_MS: u64 = 250;
/// Cap so a long crash loop does not sleep for minutes.
pub const DEFAULT_BACKOFF_MAX_MS: u64 = 8_000;

/// Delay before restart number `restart` (1-based). `restart = 0` is the
/// initial launch and never waits.
#[must_use]
pub fn backoff_delay_ms(restart: u32, base_ms: u64, max_ms: u64) -> u64 {
    if restart == 0 {
        return 0;
    }
    let shift = (restart - 1).min(20);
    base_ms.saturating_mul(1u64 << shift).min(max_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exponential_schedule_is_capped() {
        assert_eq!(backoff_delay_ms(0, 250, 8_000), 0);
        assert_eq!(backoff_delay_ms(1, 250, 8_000), 250);
        assert_eq!(backoff_delay_ms(2, 250, 8_000), 500);
        assert_eq!(backoff_delay_ms(3, 250, 8_000), 1_000);
        assert_eq!(backoff_delay_ms(4, 250, 8_000), 2_000);
        assert_eq!(backoff_delay_ms(5, 250, 8_000), 4_000);
        assert_eq!(backoff_delay_ms(6, 250, 8_000), 8_000);
        assert_eq!(backoff_delay_ms(30, 250, 8_000), 8_000);
    }

    #[test]
    fn five_restarts_match_the_documented_bound() {
        let total: u64 = (1..=DEFAULT_MAX_RESTARTS)
            .map(|restart| {
                backoff_delay_ms(restart, DEFAULT_BACKOFF_BASE_MS, DEFAULT_BACKOFF_MAX_MS)
            })
            .sum();
        assert_eq!(total, 250 + 500 + 1_000 + 2_000 + 4_000);
    }
}
