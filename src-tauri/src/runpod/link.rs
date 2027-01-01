//! The one connection to the model: an SSH tunnel on a fixed local port.
use super::pod::REMOTE_PORT;
use crate::remote_ssh::ssh_config_path;
use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub struct Link {
    child: Child,
    pub port: u16,
}

impl Drop for Link {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Keys {
    pub dir: PathBuf,
}

impl Keys {
    fn private(&self) -> PathBuf {
        self.dir.join("id_ed25519")
    }
    fn known_hosts(&self) -> PathBuf {
        self.dir.join("known_hosts")
    }

    /// The public half, made on first use for this run only.
    pub fn public(&self) -> Result<String, String> {
        let public = self.dir.join("id_ed25519.pub");
        if !public.exists() {
            private_dir(&self.dir)?;
            let _ = std::fs::remove_file(self.private());
            let made = Command::new("ssh-keygen")
                .args([
                    "-q",
                    "-t",
                    "ed25519",
                    "-N",
                    "",
                    "-C",
                    "clupiler-runpod",
                    "-f",
                ])
                .arg(self.private())
                .stdin(Stdio::null())
                .status()
                .map_err(|e| format!("Could not run ssh-keygen: {e}"))?;
            if !made.success() {
                return Err("ssh-keygen failed".into());
            }
        }
        std::fs::read_to_string(public)
            .map(|text| text.trim().to_string())
            .map_err(|e| e.to_string())
    }

    pub fn pin(&self, host: &str, port: u16, host_key: &str) -> Result<(), String> {
        std::fs::write(self.known_hosts(), format!("[{host}]:{port} {host_key}\n"))
            .map_err(|e| e.to_string())
    }
}

pub fn private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// A port nobody uses now. It is saved, so the model keeps one address.
pub fn choose_port() -> Result<u16, String> {
    (43_117..43_217)
        .find(|port| port_free(*port))
        .ok_or_else(|| "No free local port for the model".to_string())
}

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 255
        && !host.starts_with('-')
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'))
}

fn arguments(keys: &Keys, host: &str, ssh_port: u16, user: &str, port: u16) -> Vec<String> {
    let path = |path: PathBuf| ssh_config_path(&path.to_string_lossy());
    let options = [
        format!("IdentityFile={}", path(keys.private())),
        format!("UserKnownHostsFile={}", path(keys.known_hosts())),
        "GlobalKnownHostsFile=none".into(),
        "StrictHostKeyChecking=yes".into(),
        "HostKeyAlgorithms=ssh-ed25519".into(),
        "UpdateHostKeys=no".into(),
        "IdentitiesOnly=yes".into(),
        "IdentityAgent=none".into(),
        "PasswordAuthentication=no".into(),
        "KbdInteractiveAuthentication=no".into(),
        "BatchMode=yes".into(),
        "ConnectTimeout=15".into(),
        "ConnectionAttempts=1".into(),
        "ServerAliveInterval=15".into(),
        "ServerAliveCountMax=3".into(),
        "ExitOnForwardFailure=yes".into(),
        "ForwardAgent=no".into(),
        "ForwardX11=no".into(),
        "ControlMaster=no".into(),
        "ControlPath=none".into(),
        "PermitLocalCommand=no".into(),
    ];
    let mut args = vec!["-F".to_string(), "none".into(), "-T".into()];
    for option in options {
        args.push("-o".into());
        args.push(option);
    }
    args.extend([
        "-p".into(),
        ssh_port.to_string(),
        "-L".into(),
        format!("127.0.0.1:{port}:127.0.0.1:{REMOTE_PORT}"),
        "--".into(),
        format!("{user}@{host}"),
        // Reads our stdin until it closes. If Clupiler is killed the pipe closes,
        // so ssh ends too and gives the port back.
        "cat".into(),
    ]);
    args
}

impl Link {
    pub fn open(
        keys: &Keys,
        host: &str,
        ssh_port: u16,
        user: &str,
        port: u16,
    ) -> Result<Self, String> {
        if !valid_host(host) || user != "root" || ssh_port == 0 {
            return Err("Runpod gave an address Clupiler can't use".into());
        }
        if !port_free(port) {
            return Err(format!(
                "Port {port} on this Mac is in use by another program"
            ));
        }
        let mut child = Command::new("ssh")
            .args(arguments(keys, host, ssh_port, user, port))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Could not start ssh: {e}"))?;
        let errors = Arc::new(Mutex::new(String::new()));
        if let Some(mut reader) = child.stderr.take() {
            let errors = errors.clone();
            std::thread::spawn(move || {
                let mut buffer = [0; 1024];
                while let Ok(count) = reader.read(&mut buffer) {
                    if count == 0 {
                        break;
                    }
                    let mut errors = errors.lock().unwrap_or_else(|e| e.into_inner());
                    if errors.len() < 4096 {
                        errors.push_str(&String::from_utf8_lossy(&buffer[..count]));
                    }
                }
            });
        }
        let mut link = Self { child, port };
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if !link.alive() {
                std::thread::sleep(Duration::from_millis(50));
                let text = errors.lock().unwrap_or_else(|e| e.into_inner());
                let last = text.lines().last().unwrap_or("no reason given");
                return Err(format!("The connection to the pod failed: {last}"));
            }
            if TcpStream::connect_timeout(
                &([127, 0, 0, 1], port).into(),
                Duration::from_millis(100),
            )
            .is_ok()
            {
                return Ok(link);
            }
            if Instant::now() >= deadline {
                return Err("The connection to the pod took too long".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tunnel_is_pinned_and_local_only() {
        let keys = Keys {
            dir: "/tmp/a b".into(),
        };
        let args = arguments(&keys, "1.2.3.4", 2201, "root", 43117);
        let text = args.join(" ");
        assert!(text.contains("StrictHostKeyChecking=yes"));
        assert!(text.contains("UserKnownHostsFile=\"/tmp/a b/known_hosts\""));
        assert!(text.contains("-L 127.0.0.1:43117:127.0.0.1:8000"));
        assert_eq!(args.last().map(String::as_str), Some("cat"));
    }

    #[test]
    fn odd_hosts_are_refused() {
        for host in ["", "-oProxyCommand=x", "a b", "a;b", "a/b"] {
            assert!(!valid_host(host), "{host}");
        }
        assert!(valid_host("100.65.0.1"));
        assert!(valid_host("ssh.runpod.io"));
    }

    #[test]
    fn host_key_line_names_the_port() {
        let dir = std::env::temp_dir().join(format!("rp-pin-{}", uuid::Uuid::new_v4()));
        private_dir(&dir).unwrap();
        let keys = Keys { dir: dir.clone() };
        keys.pin("1.2.3.4", 2201, "ssh-ed25519 AAAA").unwrap();
        let text = std::fs::read_to_string(dir.join("known_hosts")).unwrap();
        assert_eq!(text, "[1.2.3.4]:2201 ssh-ed25519 AAAA\n");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
