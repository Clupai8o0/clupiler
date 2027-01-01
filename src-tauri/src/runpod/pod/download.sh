# CPU pod: puts one exact model version on the network volume, checks it, and waits to be removed.
status '{"state":"starting"}'
if python3 /clupiler/lease.py prove; then export CL_SELF_STOP=true; else export CL_SELF_STOP=false; fi
export HF_HOME=/workspace/.clupiler/hf HF_XET_CHUNK_CACHE_SIZE_BYTES=0 HF_HUB_DISABLE_TELEMETRY=1
for attempt in 1 2 3; do
  pip install --quiet --no-cache-dir --root-user-action=ignore huggingface_hub==2.9.0 hf_xet==1.8.2 && break
  sleep 10
done
cat > /clupiler/download.py <<'PY'
import json, os, threading, time
from huggingface_hub import HfApi, snapshot_download

repo, revision, target = os.environ["CL_MODEL"], os.environ["CL_REVISION"], os.environ["CL_DIR"]
proven = os.environ["CL_SELF_STOP"] == "true"
# Weights are read as safetensors and no code from the repo ever runs, so neither is fetched.
SKIP = ("*.py", "*.pt", "*.pth", "*.bin", "*.pkl", "*.ckpt", "*.gguf", "*.onnx")

def tell(**state):
    temporary = f"/clupiler/status.{threading.get_ident()}"
    with open(temporary, "w") as file:
        json.dump({"selfStop": proven, **state}, file)
    os.replace(temporary, "/clupiler/status.json")

def on_disk():
    total = 0
    for folder, _, names in os.walk(target):
        for name in names:
            try:
                total += os.lstat(os.path.join(folder, name)).st_size
            except OSError:
                pass
    return total

def wanted_files():
    from fnmatch import fnmatch
    info = HfApi(token=False).model_info(repo, revision=revision, files_metadata=True)
    if info.sha != revision:
        raise RuntimeError("Hugging Face returned another version of the model")
    return {f.rfilename: f.size for f in info.siblings if not any(fnmatch(f.rfilename, s) for s in SKIP)}

try:
    files = wanted_files()
    total = sum(files.values())
    finished = threading.Event()
    def watch():
        while not finished.wait(4):
            tell(state="downloading", done=min(on_disk(), total), total=total)
    tell(state="downloading", done=0, total=total)
    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    for attempt in range(5):
        try:
            snapshot_download(repo, revision=revision, local_dir=target, ignore_patterns=list(SKIP),
                              token=False, max_workers=8)
            break
        except Exception as error:
            print("download:", type(error).__name__, str(error)[:300])
            if attempt == 4:
                raise
            time.sleep(15 * (attempt + 1))
    finished.set()
    # Its last word must not land after the result.
    watcher.join()
    wrong = [n for n, size in files.items()
             if not os.path.isfile(os.path.join(target, n)) or os.path.getsize(os.path.join(target, n)) != size]
    if wrong:
        raise RuntimeError(f"{len(wrong)} files are missing or the wrong size, first {wrong[0]}")
    with open(os.path.join(target, ".complete.tmp"), "w") as file:
        json.dump({"repo": repo, "revision": revision, "bytes": total}, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(os.path.join(target, ".complete.tmp"), os.path.join(target, ".complete"))
    os.sync()
    tell(state="done", done=total, total=total)
except Exception as error:
    print("failed:", type(error).__name__, str(error)[:500])
    tell(state="failed", reason=str(error)[:300])
PY
python3 /clupiler/download.py || status '{"state":"failed","reason":"The download program could not start"}'
# Clupiler reads the result and removes the pod. If it is gone, the pod ends itself.
sleep 600
