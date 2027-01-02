use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, Manager, State};

const EVENT: &str = "power://low-power-mode";

struct PowerValues {
    system: bool,
    smoke_override: Option<bool>,
    #[cfg(target_os = "macos")]
    awake: KeepAwake<MacAssertion>,
}

impl PowerValues {
    fn new(system: bool) -> Self {
        Self {
            system,
            smoke_override: None,
            #[cfg(target_os = "macos")]
            awake: KeepAwake::default(),
        }
    }

    fn current(&self) -> bool {
        self.smoke_override.unwrap_or(self.system)
    }

    #[cfg(any(target_os = "macos", test))]
    fn set_system(&mut self, on: bool) -> bool {
        let previous = self.current();
        self.system = on;
        self.smoke_override = None;
        previous != on
    }

    fn set_smoke(&mut self, on: bool) -> bool {
        let previous = self.current();
        self.smoke_override = Some(on);
        previous != on
    }
}

pub struct PowerState(Mutex<PowerValues>);

impl PowerState {
    fn lock(&self) -> MutexGuard<'_, PowerValues> {
        match self.0.lock() {
            Ok(values) => values,
            Err(error) => {
                eprintln!("[power] recovering poisoned state lock: {error}");
                error.into_inner()
            }
        }
    }
}

#[tauri::command]
pub fn power_low_power_mode(
    window: tauri::WebviewWindow,
    state: State<'_, PowerState>,
) -> serde_json::Value {
    #[cfg(target_os = "macos")]
    {
        let mut values = state.lock();
        serde_json::json!({ "on": values.current(), "page": values.awake.page(window.label()) })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        state.lock().current().into()
    }
}

#[cfg(any(target_os = "macos", test))]
trait SleepAssertion {
    fn acquire(&mut self) -> Result<u32, String>;
    fn release(&mut self, id: u32) -> Result<(), String>;
}

#[cfg(any(target_os = "macos", test))]
struct PowerPage {
    number: u32,
    latest_request: u64,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
struct KeepAwake<A> {
    windows: std::collections::HashSet<String>,
    pages: std::collections::HashMap<String, PowerPage>,
    next_page: u32,
    assertion: A,
    id: Option<u32>,
    retrying_release: bool,
}

#[cfg(any(target_os = "macos", test))]
impl<A: SleepAssertion> KeepAwake<A> {
    // The initial power read gives this document a token. A reload reuses
    // the window label, but must never accept an old document's vote.
    fn page(&mut self, label: &str) -> u32 {
        let page = self.pages.entry(label.to_owned()).or_insert_with(|| {
            self.next_page = self.next_page.wrapping_add(1);
            PowerPage {
                number: self.next_page,
                latest_request: 0,
            }
        });
        page.number
    }

    fn set_for_page(&mut self, label: &str, page: u32, request: u64, on: bool) -> Result<(), String> {
        let Some(current) = self.pages.get_mut(label) else {
            return Ok(());
        };
        // Equal numbers are retries of the same idempotent operation.
        if current.number != page || request < current.latest_request {
            return Ok(());
        }
        current.latest_request = request;
        self.set(label, on)
    }

    fn set(&mut self, label: &str, on: bool) -> Result<(), String> {
        if !on {
            self.windows.remove(label);
            return self.release_if_idle();
        }
        if self.id.is_none() {
            self.id = Some(self.assertion.acquire()?);
        }
        self.windows.insert(label.to_owned());
        Ok(())
    }

    fn window_closed(&mut self, label: &str) -> Result<(), String> {
        self.pages.remove(label);
        self.set(label, false)
    }

    fn release_if_idle(&mut self) -> Result<(), String> {
        if self.windows.is_empty() {
            if let Some(id) = self.id {
                self.assertion.release(id)?;
                self.id = None;
            }
        }
        Ok(())
    }

    fn retry_release(&mut self) -> bool {
        self.retrying_release = self.release_if_idle().is_err();
        self.retrying_release
    }
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct MacAssertion;

#[cfg(target_os = "macos")]
#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOPMAssertionCreateWithName(
        kind: *const std::ffi::c_void,
        level: u32,
        name: *const std::ffi::c_void,
        id: *mut u32,
    ) -> i32;
    fn IOPMAssertionRelease(id: u32) -> i32;
}

#[cfg(target_os = "macos")]
impl SleepAssertion for MacAssertion {
    fn acquire(&mut self) -> Result<u32, String> {
        use objc2_foundation::ns_string;
        const LEVEL_ON: u32 = 255; // kIOPMAssertionLevelOn
        let kind = ns_string!("PreventUserIdleSystemSleep");
        let name = ns_string!("Clupiler: agents are working");
        let mut id = 0;
        // SAFETY: NSString is toll-free bridged to CFString. Both strings live
        // through the call and the output points to a writable IOPMAssertionID.
        let result = unsafe {
            IOPMAssertionCreateWithName(
                std::ptr::from_ref(kind).cast(),
                LEVEL_ON,
                std::ptr::from_ref(name).cast(),
                &mut id,
            )
        };
        if result != 0 {
            return Err(format!("could not prevent idle sleep: {result:#x}"));
        }
        Ok(id)
    }

    fn release(&mut self, id: u32) -> Result<(), String> {
        // SAFETY: The power mutex serializes access to the ID returned above.
        let result = unsafe { IOPMAssertionRelease(id) };
        if result != 0 {
            return Err(format!("could not release idle sleep assertion: {result:#x}"));
        }
        Ok(())
    }
}

#[tauri::command]
pub fn keep_awake_set(
    window: tauri::WebviewWindow,
    on: bool,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let page = request
            .headers()
            .get("x-clupiler-page")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u32>().ok())
            .ok_or("missing power page")?;
        let sequence = request
            .headers()
            .get("x-clupiler-request")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .ok_or("missing power request number")?;
        let state = window.state::<PowerState>();
        let mut values = state.lock();
        values.awake.set_for_page(window.label(), page, sequence, on)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, on, request);
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub fn window_closed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<PowerState>() else {
        return;
    };
    let mut values = state.lock();
    let Err(error) = values.awake.window_closed(label) else {
        return;
    };
    if values.awake.retrying_release {
        return;
    }
    values.awake.retrying_release = true;
    drop(values);
    crate::error_log::report_rust("power", &error);
    // The old page can't retry. A new page can already be working under
    // the same label, so recheck the set without removing the label again.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut seconds = 1;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(seconds)).await;
            if !app.state::<PowerState>().lock().awake.retry_release() {
                return;
            }
            seconds = (seconds * 2).min(60);
        }
    });
}

fn emit_change(app: &AppHandle, on: bool, reason: &str) -> Result<(), String> {
    app.emit(EVENT, on).map_err(|error| {
        let message = format!("[power] failed to emit low power mode {on} ({reason}): {error}");
        eprintln!("{message}");
        message
    })?;
    eprintln!("[power] low power mode {on} ({reason})");
    Ok(())
}

#[tauri::command]
pub fn smoke_set_low_power_mode(
    app: AppHandle,
    _smoke_state: State<'_, crate::smoke::SmokeState>,
    power_state: State<'_, PowerState>,
    on: bool,
) -> Result<(), String> {
    if !crate::smoke::is_enabled(&app) {
        return Err("smoke commands need a debug smoke build".into());
    }
    // Keep the lock through emission so concurrent system and smoke changes
    // reach windows in the same order as updates to the command's value.
    let mut values = power_state.lock();
    if values.set_smoke(on) {
        emit_change(&app, on, "smoke")?;
    }
    Ok(())
}

pub fn install(app: &AppHandle) {
    if !app.manage(PowerState(Mutex::new(PowerValues::new(system_value())))) {
        eprintln!("[power] observer already installed");
        return;
    }
    #[cfg(target_os = "macos")]
    install_observer(app);
}

#[cfg(target_os = "macos")]
fn system_value() -> bool {
    objc2::available!(macos = 12.0)
        && objc2_foundation::NSProcessInfo::processInfo().isLowPowerModeEnabled()
}

#[cfg(not(target_os = "macos"))]
fn system_value() -> bool {
    false
}

#[cfg(target_os = "macos")]
fn system_changed(app: &AppHandle) {
    let state = app.state::<PowerState>();
    let mut values = state.lock();
    let on = system_value();
    if values.set_system(on) {
        // emit_change logs the failure; a notification has no caller to return it to.
        if let Err(error) = emit_change(app, on, "system") {
            crate::error_log::report_rust("power", &error);
        }
    }
}

#[cfg(target_os = "macos")]
fn install_observer(app: &AppHandle) {
    use block2::RcBlock;
    use objc2_foundation::{ns_string, NSNotification, NSNotificationCenter};
    use std::ptr::NonNull;

    if !objc2::available!(macos = 12.0) {
        return;
    }
    let handle = app.clone();
    let callback = RcBlock::new(move |_: NonNull<NSNotification>| system_changed(&handle));
    // Use the notification's verified raw name to avoid linking its macOS 12+
    // global symbol, which would prevent launch on older supported macOS versions.
    let name = ns_string!("NSProcessInfoPowerStateDidChangeNotification");
    // SAFETY: No object filter or operation queue imposes additional requirements.
    // The callback captures only a Send + Sync AppHandle and serializes state access.
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(name),
            None,
            None,
            &callback,
        )
    };
    // The default center retains the callback; deliberately retain its token for
    // the entire app lifetime so the observer never stops receiving notifications.
    std::mem::forget(observer);
    // Cover a system change between the initial read and observer registration.
    system_changed(app);
}

#[cfg(test)]
mod tests {
    use super::{KeepAwake, PowerValues, SleepAssertion};

    #[derive(Default)]
    struct FakeAssertion {
        changes: Vec<bool>,
        fail_release: bool,
    }

    impl SleepAssertion for FakeAssertion {
        fn acquire(&mut self) -> Result<u32, String> {
            self.changes.push(true);
            Ok(42)
        }

        fn release(&mut self, id: u32) -> Result<(), String> {
            assert_eq!(id, 42);
            if std::mem::take(&mut self.fail_release) {
                return Err("busy".into());
            }
            self.changes.push(false);
            Ok(())
        }
    }

    #[test]
    fn keep_awake_releases_only_after_the_last_window_stops() {
        let mut awake = KeepAwake::<FakeAssertion>::default();
        awake.set("first", true).unwrap();
        awake.set("second", true).unwrap();
        awake.set("first", false).unwrap();
        assert_eq!(awake.assertion.changes, [true]);
        awake.set("second", false).unwrap();
        assert_eq!(awake.assertion.changes, [true, false]);
    }

    #[test]
    fn keep_awake_drops_a_destroyed_window() {
        let mut awake = KeepAwake::<FakeAssertion>::default();
        awake.set("first", true).unwrap();
        awake.window_closed("other").unwrap();
        assert_eq!(awake.assertion.changes, [true]);
        awake.window_closed("first").unwrap();
        assert_eq!(awake.assertion.changes, [true, false]);
    }

    #[test]
    fn keep_awake_ignores_requests_from_a_previous_page() {
        let mut awake = KeepAwake::<FakeAssertion>::default();
        let first = awake.page("main");
        awake.set_for_page("main", first, 1, true).unwrap();
        awake.window_closed("main").unwrap();
        awake.set_for_page("main", first, 2, true).unwrap();
        let second = awake.page("main");
        assert_ne!(first, second);
        awake.set_for_page("main", first, 3, true).unwrap();
        assert_eq!(awake.assertion.changes, [true, false]);
        awake.set_for_page("main", second, 1, true).unwrap();
        awake.set_for_page("main", first, 4, false).unwrap();
        assert_eq!(awake.assertion.changes, [true, false, true]);
    }

    #[test]
    fn keep_awake_ignores_an_old_request_that_arrives_after_release() {
        let mut awake = KeepAwake::<FakeAssertion>::default();
        let page = awake.page("main");
        awake.set_for_page("main", page, 2, false).unwrap();
        awake.set_for_page("main", page, 1, true).unwrap();
        assert!(awake.assertion.changes.is_empty());
        awake.set_for_page("main", page, 4, true).unwrap();
        awake.set_for_page("main", page, 3, false).unwrap();
        assert_eq!(awake.assertion.changes, [true]);
    }

    #[test]
    fn keep_awake_repeated_requests_are_one_hold() {
        let mut awake = KeepAwake::<FakeAssertion>::default();
        awake.set("first", true).unwrap();
        awake.set("first", true).unwrap();
        awake.set("first", false).unwrap();
        awake.window_closed("first").unwrap();
        assert_eq!(awake.assertion.changes, [true, false]);
    }

    #[test]
    fn keep_awake_retry_after_close_preserves_new_work() {
        let mut awake = KeepAwake::<FakeAssertion>::default();
        awake.set("first", true).unwrap();
        awake.assertion.fail_release = true;
        assert!(awake.window_closed("first").is_err());
        awake.set("second", true).unwrap();
        assert!(!awake.retry_release());
        assert_eq!(awake.assertion.changes, [true]);
        awake.assertion.fail_release = true;
        assert!(awake.window_closed("second").is_err());
        for _ in 0..4 {
            awake.assertion.fail_release = true;
            assert!(awake.retry_release());
        }
        assert!(!awake.retry_release());
        assert_eq!(awake.assertion.changes, [true, false]);
    }

    #[test]
    fn unchanged_system_value_does_not_emit() {
        let mut values = PowerValues::new(false);
        assert!(!values.set_system(false));
        assert!(values.set_system(true));
        assert!(!values.set_system(true));
        assert!(values.set_system(false));
    }

    #[test]
    fn smoke_override_takes_precedence_in_both_directions() {
        for system in [false, true] {
            let mut values = PowerValues::new(system);
            assert_eq!(values.current(), system);
            assert!(values.set_smoke(!system));
            assert_eq!(values.current(), !system);
            assert_eq!(values.system, system);
            assert!(values.set_smoke(system));
            assert_eq!(values.current(), system);
        }
    }

    #[test]
    fn repeated_smoke_value_does_not_emit() {
        let mut values = PowerValues::new(false);
        assert!(!values.set_smoke(false));
        assert!(values.set_smoke(true));
        assert!(!values.set_smoke(true));
    }

    #[test]
    fn system_notification_restores_real_value_and_clears_override() {
        let mut values = PowerValues::new(false);
        assert!(values.set_smoke(true));
        assert!(values.set_system(false));
        assert!(!values.current());
        assert_eq!(values.smoke_override, None);
        assert!(!values.set_system(false));
    }

    #[test]
    fn system_change_matching_override_clears_it_without_duplicate_event() {
        let mut values = PowerValues::new(false);
        assert!(values.set_smoke(true));
        assert!(!values.set_system(true));
        assert!(values.system);
        assert_eq!(values.smoke_override, None);
        assert!(values.set_system(false));
        assert!(!values.current());
    }
}
