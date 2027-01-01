# Runs inside every pod Clupiler starts, before anything else. Needs bash and python3.
set -u
umask 077
mkdir -p /clupiler /run/sshd
exec > >(tee -a /clupiler/log) 2>&1

# The only things Clupiler ever asks a running pod, through Runpod's exec call.
cat > /clupiler/ask.sh <<'ASK'
case "${1:-}" in
  clupiler-status) cat /clupiler/status.json 2>/dev/null || echo '{"state":"starting"}' ;;
  clupiler-host-key) cut -d' ' -f1,2 /clupiler/host_key.pub ;;
  clupiler-log) tail -c 6000 /clupiler/log ;;
  *) exit 127 ;;
esac
ASK

cat > /clupiler/status.py <<'PY'
import json, os, sys
state = dict(json.loads(sys.argv[1]))
temporary = f"/clupiler/status.{os.getpid()}"
with open(temporary, "w") as file:
    json.dump(state, file)
os.replace(temporary, "/clupiler/status.json")
PY
status() { python3 /clupiler/status.py "$1"; }

# Uses the key Runpod puts in each pod, which only reaches this pod.
cat > /clupiler/lease.py <<'PY'
import datetime, json, os, sys, time, urllib.request

BASE = "https://api.runpod.io/v2/pods/" + os.environ["RUNPOD_POD_ID"]

def call(method, path="", body=None):
    request = urllib.request.Request(BASE + path, method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": "Bearer " + os.environ["RUNPOD_API_KEY"],
                 "Content-Type": "application/json", "User-Agent": "clupiler-pod"})
    with urllib.request.urlopen(request, timeout=20) as reply:
        text = reply.read()
        return json.loads(text) if text else {}

def stamp(value):
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()

def prove():
    # Writes back the stop time the pod already has, so nothing changes.
    now = call("GET").get("stopAt")
    if not now:
        return False
    after = call("PATCH", "", {"stopAt": now}).get("stopAt")
    return bool(after) and abs(stamp(after) - stamp(now)) < 2

def guard(minutes, most, rate):
    # A pod from the queue starts with no stop time. It gets one before it may do any work.
    for attempt in range(6):
        try:
            pod = call("GET")
            # The card's limit was worked out with its own price.
            if float(pod.get("cost") or 0) > rate + 0.01:
                return False
            if pod.get("stopAt"):
                return True
            # Pulling the image is paid time too, so the longest time counts from the start.
            began = stamp(pod.get("startedAt") or pod["createdAt"])
            at = min(time.time() + minutes * 60, began + most * 60)
            if at < time.time() + 30:
                return False
            at = datetime.datetime.fromtimestamp(at, datetime.timezone.utc)
            if call("PATCH", "", {"stopAt": at.isoformat(timespec="seconds")}).get("stopAt"):
                return True
        except Exception as error:
            print("lease:", type(error).__name__, getattr(error, "code", ""))
        time.sleep(10)
    return False

if sys.argv[1] == "prove":
    try:
        ok = prove()
    except Exception as error:
        print("self-stop check:", type(error).__name__, getattr(error, "code", ""))
        ok = False
    sys.exit(0 if ok else 1)
if sys.argv[1] == "guard":
    if guard(int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])):
        sys.exit(0)
    # No stop time could be set, so the pod must go now. It has done no work yet and the
    # model is on the storage, so removing it loses nothing.
    while True:
        for method, path, body in (("POST", "/action", {"action": "stop"}), ("DELETE", "", None)):
            try:
                call(method, path, body)
            except Exception as error:
                print("stop:", method, type(error).__name__, getattr(error, "code", ""))
            time.sleep(15)
PY
