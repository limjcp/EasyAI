//! Platform seams: local wall clock, user-idle time, process termination and
//! per-launch randomness (native worker app, Task 4).
//!
//! Kept in one module so the supervisor stays testable: integration tests
//! inject the wall clock and idle time through `SupervisorOptions`, and only
//! the production entrypoints call these functions.

use crate::policy::LocalMoment;

/// Windows `CREATE_NO_WINDOW`: a bundled sidecar must not flash a console.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Windows `CREATE_NEW_PROCESS_GROUP`.
pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// Current local wall clock (ISO weekday + minutes since midnight).
#[must_use]
pub fn local_moment() -> LocalMoment {
    imp::local_moment()
}

/// Milliseconds since the last keyboard/mouse input. `None` when the platform
/// cannot report it (the idle gate then fails closed).
#[must_use]
pub fn idle_millis() -> Option<u64> {
    imp::idle_millis()
}

/// Terminates a process by id. Returns false when it was already gone or the
/// platform refused (never panics: kill is best-effort after the grace).
#[must_use]
pub fn terminate(pid: u32) -> bool {
    imp::terminate(pid)
}

/// 32 random bytes, lowercase hex (64 chars). Used for the per-launch
/// `SIDECAR_STATUS_TOKEN`; never persisted.
#[must_use]
pub fn random_token_hex() -> String {
    let mut bytes = [0u8; 32];
    imp::fill_random(&mut bytes);
    let mut out = String::with_capacity(64);
    for byte in bytes {
        out.push(char::from(HEX[(byte >> 4) as usize]));
        out.push(char::from(HEX[(byte & 0x0f) as usize]));
    }
    out
}

const HEX: [u8; 16] = *b"0123456789abcdef";

#[cfg(windows)]
mod imp {
    use super::LocalMoment;
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    #[derive(Default)]
    struct SystemTime {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }

    #[repr(C)]
    struct LastInputInfo {
        cb_size: u32,
        tick: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetLocalTime(system_time: *mut SystemTime);
        fn GetTickCount() -> u32;
        fn GetLastInputInfo(last_input_info: *mut LastInputInfo) -> i32;
        fn OpenProcess(access: u32, inherit: i32, process_id: u32) -> *mut c_void;
        fn TerminateProcess(handle: *mut c_void, exit_code: u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(algorithm: *mut c_void, buffer: *mut u8, length: u32, flags: u32)
            -> i32;
    }

    const PROCESS_TERMINATE: u32 = 0x0001;
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;

    pub(super) fn local_moment() -> LocalMoment {
        let mut time = SystemTime::default();
        // SAFETY: GetLocalTime fills a SYSTEMTIME we own.
        unsafe { GetLocalTime(&mut time) };
        let weekday = match time.day_of_week {
            0 => 7, // Windows Sunday=0, ISO Sunday=7
            other => u8::try_from(other).unwrap_or(1).clamp(1, 7),
        };
        LocalMoment {
            weekday,
            minute_of_day: time.hour.saturating_mul(60).saturating_add(time.minute),
        }
    }

    pub(super) fn idle_millis() -> Option<u64> {
        let mut info = LastInputInfo {
            cb_size: u32::try_from(std::mem::size_of::<LastInputInfo>()).ok()?,
            tick: 0,
        };
        // SAFETY: the struct is initialized and cbSize matches its size.
        let ok = unsafe { GetLastInputInfo(&mut info) };
        if ok == 0 {
            return None;
        }
        // SAFETY: no arguments, no failure mode.
        let now = unsafe { GetTickCount() };
        Some(u64::from(now.wrapping_sub(info.tick)))
    }

    pub(super) fn terminate(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        // SAFETY: OpenProcess returns a handle we must close; all paths below
        // close it exactly once.
        let handle = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if handle.is_null() {
            return false;
        }
        // SAFETY: handle is a live process handle with PROCESS_TERMINATE.
        let terminated = unsafe { TerminateProcess(handle, 1) } != 0;
        // SAFETY: closing our only reference to the handle.
        unsafe { CloseHandle(handle) };
        terminated
    }

    pub(super) fn fill_random(bytes: &mut [u8]) {
        let length = u32::try_from(bytes.len()).unwrap_or(0);
        // SAFETY: buffer is valid for `length` bytes and flags request the
        // system-preferred RNG (no algorithm handle needed).
        let status = unsafe {
            BCryptGenRandom(
                ptr::null_mut(),
                bytes.as_mut_ptr(),
                length,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            // Never hand out an all-zero token: mix time + pid as a last
            // resort. This cannot realistically be reached (bcrypt is always
            // present on supported Windows), but failing open would be worse.
            let mut seed = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos() as u64)
                .unwrap_or(0)
                ^ u64::from(std::process::id());
            for byte in bytes.iter_mut() {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                *byte = (seed & 0xff) as u8;
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn local_moment_is_a_valid_wall_clock() {
            let now = local_moment();
            assert!((1..=7).contains(&now.weekday));
            assert!(now.minute_of_day < 24 * 60);
        }

        #[test]
        fn random_tokens_are_hex_and_unique() {
            let first = crate::platform::random_token_hex();
            let second = crate::platform::random_token_hex();
            assert_eq!(first.len(), 64);
            assert!(first.chars().all(|c| c.is_ascii_hexdigit()));
            assert_ne!(first, second);
        }
    }
}

#[cfg(unix)]
mod imp {
    use super::LocalMoment;
    use std::ffi::c_int;
    use std::io::Read;

    extern "C" {
        fn kill(pid: c_int, signal: c_int) -> c_int;
    }

    // CoreGraphics query used by macOS idle time. `kCGAnyInputEventType` is
    // `0xFFFFFFFF`; `kCGEventSourceStateCombinedSessionState` is `0`.
    #[cfg(target_os = "macos")]
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }

    const SIGKILL: c_int = 9;

    /// UTC fallback for non-macOS Unix, and for macOS if `localtime_r` fails.
    fn utc_moment() -> LocalMoment {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0);
        let days = seconds / 86_400;
        // 1970-01-01 was a Thursday (ISO 4).
        let weekday = u8::try_from((days + 3) % 7 + 1).unwrap_or(1);
        let minute_of_day = u16::try_from((seconds % 86_400) / 60).unwrap_or(0);
        LocalMoment {
            weekday,
            minute_of_day,
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub(super) fn local_moment() -> LocalMoment {
        // No libc dependency off Windows: UTC is used on non-macOS Unix (the
        // shipped targets are Windows x64 and macOS).
        utc_moment()
    }

    #[cfg(target_os = "macos")]
    pub(super) fn local_moment() -> LocalMoment {
        use std::mem::MaybeUninit;

        // SAFETY: a null pointer asks libc for the current time.
        let now = unsafe { libc::time(std::ptr::null_mut()) };
        let mut local = MaybeUninit::<libc::tm>::uninit();
        // SAFETY: `now` is a valid time_t and `local` points to writable
        // storage for one `struct tm`; `localtime_r` fills it on success.
        let converted = unsafe { libc::localtime_r(&now, local.as_mut_ptr()) };
        if converted.is_null() {
            return utc_moment();
        }
        // SAFETY: `localtime_r` returned non-null, so it initialized `local`.
        let local = unsafe { local.assume_init() };
        let weekday = match local.tm_wday {
            0 => 7, // C Sunday=0, ISO Sunday=7
            1..=6 => u8::try_from(local.tm_wday).unwrap_or(1),
            _ => 1,
        };
        let minute_of_day = u16::try_from(
            local
                .tm_hour
                .saturating_mul(60)
                .saturating_add(local.tm_min),
        )
        .unwrap_or(0);
        LocalMoment {
            weekday,
            minute_of_day,
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub(super) fn idle_millis() -> Option<u64> {
        None
    }

    #[cfg(target_os = "macos")]
    pub(super) fn idle_millis() -> Option<u64> {
        const COMBINED_SESSION_STATE: i32 = 0;
        const ANY_INPUT_EVENT_TYPE: u32 = 0xFFFF_FFFF;

        // SAFETY: CoreGraphics has no memory preconditions for this query.
        let seconds = unsafe {
            CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION_STATE, ANY_INPUT_EVENT_TYPE)
        };
        if !seconds.is_finite() || seconds < 0.0 {
            return None;
        }
        let millis = seconds * 1000.0;
        if millis >= u64::MAX as f64 {
            return None;
        }
        // `millis` is finite, nonnegative, and bounded above, so the cast is
        // lossy only in the sub-millisecond fraction.
        Some(millis as u64)
    }

    pub(super) fn terminate(pid: u32) -> bool {
        let Ok(pid) = c_int::try_from(pid) else {
            return false;
        };
        // SAFETY: kill with SIGKILL has no memory-safety preconditions.
        unsafe { kill(pid, SIGKILL) == 0 }
    }

    pub(super) fn fill_random(bytes: &mut [u8]) {
        let mut file = std::fs::File::open("/dev/urandom").expect("open /dev/urandom");
        file.read_exact(bytes).expect("read /dev/urandom");
    }

    #[cfg(all(test, target_os = "macos"))]
    mod tests {
        use super::*;

        #[test]
        fn local_moment_is_a_valid_macos_wall_clock() {
            let now = local_moment();
            assert!((1..=7).contains(&now.weekday));
            assert!(now.minute_of_day < 24 * 60);
        }

        #[test]
        fn idle_millis_is_absent_or_finite() {
            if let Some(millis) = idle_millis() {
                // `u64` is already nonnegative; this guards against a bogus
                // saturated float conversion.
                assert!(millis < u64::MAX, "idle milliseconds must be finite");
            }
        }
    }
}
