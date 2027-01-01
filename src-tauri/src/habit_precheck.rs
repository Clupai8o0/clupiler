use crate::operator_policy::{run_command, VerifyRuns};
use std::path::Path;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(30);
const OUTPUT_BYTES: usize = 4096;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    code: Option<i32>,
    timed_out: bool,
    output: String,
}

#[tauri::command]
pub async fn habit_precheck(command: String, cwd: String) -> Result<CheckResult, String> {
    tauri::async_runtime::spawn_blocking(move || check(Path::new(&cwd), &command, TIMEOUT))
        .await
        .map_err(|error| error.to_string())?
}

fn check(cwd: &Path, command: &str, timeout: Duration) -> Result<CheckResult, String> {
    // Private lease: cancelling an operator verification cannot cancel a habit.
    let mut lease = VerifyRuns::default().start("habit".into())?;
    lease.raw_tail_bytes = Some(OUTPUT_BYTES);
    let result = run_command(cwd, command, lease, timeout, std::env::vars_os().collect())?;
    Ok(CheckResult {
        code: result.exit_code,
        timed_out: result.timed_out,
        output: result.output,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn accepts_success_and_requires_a_folder() {
        let cwd = std::env::temp_dir();
        let result = check(&cwd, "exit 0", TIMEOUT).unwrap();
        assert_eq!(result.code, Some(0));
        assert!(!result.timed_out);
        assert!(check(Path::new("Cargo.toml"), "exit 0", TIMEOUT).is_err());
    }

    #[test]
    fn returns_the_exit_code_and_combined_output() {
        let result = check(
            &std::env::temp_dir(),
            "printf checking; printf ' failed' >&2; exit 3",
            TIMEOUT,
        ).unwrap();
        assert_eq!(serde_json::to_value(result).unwrap(), serde_json::json!({
            "code": 3, "timedOut": false, "output": "checking failed"
        }));
    }

    #[test]
    fn caps_the_tail_at_four_kib_on_a_character_boundary() {
        let result = check(&std::env::temp_dir(), "printf 'é%4095s' end", TIMEOUT).unwrap();
        assert_eq!(result.output.len(), 4095);
        assert!(result.output.ends_with("end"));
    }

    #[test]
    fn keeps_the_end_even_if_one_line_exceeds_the_verify_buffer() {
        let result = check(&std::env::temp_dir(), "printf '%70000s' end", TIMEOUT).unwrap();
        assert_eq!(result.output.len(), OUTPUT_BYTES);
        assert!(result.output.ends_with("end"));
    }

    #[test]
    fn times_out_with_a_background_child_holding_the_pipe() {
        let start = std::time::Instant::now();
        let result = check(
            &std::env::temp_dir(),
            "sleep 30 & wait",
            Duration::from_millis(200),
        ).unwrap();
        assert!(result.timed_out);
        assert!(start.elapsed() < Duration::from_secs(4));
    }
}
