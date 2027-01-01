# GPU pod: answers only on its own localhost.
if [ -n "${CL_GUARD:-}" ]; then
  status '{"state":"starting"}'
  python3 /clupiler/lease.py guard "$CL_GUARD" "$CL_GUARD_MOST" "$CL_GUARD_RATE" || exit 1
fi
fail() { status "{\"state\":\"failed\",\"reason\":\"$1\"}"; echo "failed: $1"; sleep 240; exit 1; }

connect() {
  for attempt in 1 2 3 4; do
    command -v /usr/sbin/sshd >/dev/null && break
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openssh-server
    sleep 5
  done
  printf '%s\n' "$PUBLIC_KEY" > /clupiler/authorized_keys
  ssh-keygen -q -t ed25519 -N '' -f /clupiler/host_key
  # This key opens one door: a tunnel to the model. No shell, no other port.
  cat > /clupiler/sshd_config <<'SSHD'
Port 22
HostKey /clupiler/host_key
AuthorizedKeysFile /clupiler/authorized_keys
StrictModes no
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
AllowAgentForwarding no
AllowStreamLocalForwarding no
X11Forwarding no
PermitTTY no
PermitUserRC no
GatewayPorts no
AllowTcpForwarding local
PermitOpen 127.0.0.1:8000
ForceCommand /bin/cat
ClientAliveInterval 30
ClientAliveCountMax 4
SSHD
  while true; do /usr/sbin/sshd -D -e -f /clupiler/sshd_config; sleep 2; done
}
# Finish the stop-time check before the host key can signal that loading has begun.
if [ "${CL_FETCH:-}" = 1 ]; then
  if python3 /clupiler/lease.py prove; then export CL_SELF_STOP=true; else export CL_SELF_STOP=false; fi
fi
connect &

if [ "${CL_FETCH:-}" = 1 ]; then
  # Leave the download's own reason for Clupiler to read.
  if ! fetch; then sleep 240; exit 1; fi
fi
[ -f "$CL_DIR/.complete" ] || fail "The model is not on the storage, or its download never finished"

cat > /clupiler/serve.py <<'PY'
import json, os
environment = {k: v for k, v in os.environ.items() if k not in ("RUNPOD_API_KEY", "PUBLIC_KEY", "CL_ARGS")}
environment.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", VLLM_NO_USAGE_STATS="1", DO_NOT_TRACK="1",
                   PYTORCH_CUDA_ALLOC_CONF="expandable_segments:True")
command = ["vllm", "serve", os.environ["CL_DIR"], "--served-model-name", os.environ["CL_NAME"],
           "--host", "127.0.0.1", "--port", "8000", "--load-format", "safetensors",
           "--max-model-len", os.environ["CL_CONTEXT"], *json.loads(os.environ["CL_ARGS"])]
print("starting:", " ".join(command))
os.execvpe(command[0], command, environment)
PY
status "{\"state\":\"loading\",\"selfStop\":${CL_SELF_STOP:-false},\"at\":$(date +%s)}"
python3 /clupiler/serve.py
fail "The model program stopped"
