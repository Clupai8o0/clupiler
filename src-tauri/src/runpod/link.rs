//! A private SSH forward, with an HTTP relay only for chat models.
use super::guard;
use super::pod::REMOTE_PORT;
use super::relay::Relay;
use super::types::Kind;
use crate::remote_ssh::ssh_config_path;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

pub struct Link {
    child: Arc<Mutex<Child>>,
    pub port: u16,
    pub inner_port: u16,
    relay: Option<Relay>,
}

impl Drop for Link {
    fn drop(&mut self) {
        drop(self.relay.take());
        let mut child = guard(&self.child);
        let _ = child.kill();
        let _ = child.wait();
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
pub fn choose_port(reserved: &[u16]) -> Result<u16, String> {
    (43_117..43_217)
        .find(|port| !reserved.contains(port) && port_free(*port))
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
        kind: Kind,
    ) -> Result<Self, String> {
        if !valid_host(host) || user != "root" || ssh_port == 0 {
            return Err("Runpod gave an address Clupiler can't use".into());
        }
        Self::open_with(port, kind, |inner| {
            let mut ssh = Command::new("ssh");
            ssh.args(arguments(keys, host, ssh_port, user, inner));
            ssh
        })
    }

    pub(super) fn open_with(
        port: u16,
        kind: Kind,
        mut ssh: impl FnMut(u16) -> Command,
    ) -> Result<Self, String> {
        // ComfyUI speaks WebSocket as well as HTTP. Let ssh own its port directly.
        let listener = if kind == Kind::Text {
            Some(
                TcpListener::bind(("127.0.0.1", port))
                    .map_err(|_| format!("Port {port} on this Mac is in use by another program"))?,
            )
        } else {
            None
        };
        let mut retries = 2;
        loop {
            let inner_port = if listener.is_some() {
                TcpListener::bind("127.0.0.1:0")
                    .and_then(|socket| socket.local_addr())
                    .map_err(|e| format!("Could not choose a port for ssh: {e}"))?
                    .port()
            } else {
                port
            };
            let child = ssh(inner_port)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("Could not start ssh: {e}"))?;
            let mut link = Self {
                child: Arc::new(Mutex::new(child)),
                port,
                inner_port,
                relay: None,
            };
            if let Err(reason) = link.wait_for_tunnel() {
                if listener.is_some() && retries > 0 && reason.kind() == io::ErrorKind::AddrInUse {
                    retries -= 1;
                    continue;
                }
                return Err(reason.to_string());
            }
            let Some(listener) = listener else {
                return Ok(link);
            };
            let child = link.child.clone();
            link.relay = Some(
                Relay::start(listener, inner_port, move || {
                    matches!(guard(&child).try_wait(), Ok(None))
                })
                .map_err(|e| format!("Could not start the relay on port {}: {e}", link.port))?,
            );
            return Ok(link);
        }
    }

    fn wait_for_tunnel(&mut self) -> io::Result<()> {
        let mut stderr = guard(&self.child).stderr.take().unwrap();
        let errors = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = stderr.by_ref().take(4096).read_to_end(&mut bytes);
            let _ = io::copy(&mut stderr, &mut io::sink());
            bytes
        });
        // A different process could have won the port. Wait for the pod's
        // forced cat command, which only runs after ssh has bound the forward.
        let (tx, rx) = mpsc::channel();
        let mut stdout = guard(&self.child).stdout.take().unwrap();
        std::thread::spawn(move || {
            let mut byte = [0];
            if stdout.read_exact(&mut byte).is_ok() && byte == [1] {
                let _ = tx.send(());
            }
        });
        let _ = guard(&self.child).stdin.as_mut().unwrap().write_all(&[1]);
        let mut ready = false;
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if !self.alive() {
                let bytes = errors.join().unwrap_or_default();
                let text = String::from_utf8_lossy(&bytes);
                let last = text.lines().last().unwrap_or("no reason given");
                let kind = if text.contains("Address already in use")
                    || text.contains("Could not request local forwarding")
                    || !port_free(self.inner_port)
                {
                    io::ErrorKind::AddrInUse
                } else {
                    io::ErrorKind::Other
                };
                return Err(io::Error::new(
                    kind,
                    format!("The connection to the pod failed: {last}"),
                ));
            }
            ready |= rx.try_recv().is_ok();
            if ready
                && TcpStream::connect_timeout(
                    &([127, 0, 0, 1], self.inner_port).into(),
                    Duration::from_millis(100),
                )
                .is_ok()
            {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "The connection to the pod took too long",
                ));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    pub fn alive(&self) -> bool {
        matches!(guard(&self.child).try_wait(), Ok(None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_saved_port_is_reported_before_starting_ssh() {
        let held = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = held.local_addr().unwrap().port();
        let error = Link::open_with(port, Kind::Text, |_| panic!("started ssh"))
            .err()
            .unwrap();
        assert_eq!(
            error,
            format!("Port {port} on this Mac is in use by another program")
        );
    }

    #[cfg(unix)]
    #[test]
    fn reserves_the_saved_port_and_retries_a_stolen_inner_port() {
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let mut listeners = Vec::new();
        let mut attempts = 0;
        let link = Link::open_with(port, Kind::Text, |inner| {
            assert!(!port_free(port));
            assert_ne!(inner, port);
            attempts += 1;
            if attempts == 1 {
                // The other program has already released the port.
                let mut failed = Command::new("sh");
                failed.args([
                    "-c",
                    "echo 'Address already in use' >&2; echo 'forwarding failed' >&2; exit 1",
                ]);
                return failed;
            }
            listeners.push(TcpListener::bind(("127.0.0.1", inner)).unwrap());
            if listeners.len() == 1 {
                let mut failed = Command::new("sh");
                failed.args(["-c", "exit 1"]);
                failed
            } else {
                Command::new("cat")
            }
        })
        .unwrap();
        assert_eq!(listeners.len(), 2);
        assert_eq!(link.port, port);
        drop(link);
        // Another test may hold it for a moment.
        let until = Instant::now() + Duration::from_secs(5);
        while !port_free(port) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(port_free(port));
    }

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
