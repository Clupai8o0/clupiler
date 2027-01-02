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
