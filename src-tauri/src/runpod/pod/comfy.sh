# Everything written by the browser stays on the GPU pod, even with kept weights.
unset RUNPOD_API_KEY PUBLIC_KEY VLLM_API_KEY HF_TOKEN
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 DO_NOT_TRACK=1
mkdir -p /clupiler/comfy || fail "Could not make the ComfyUI folder"
cat > /clupiler/models.yaml <<YAML
clupiler:
  base_path: "$CL_DIR/split_files"
  diffusion_models: diffusion_models
  text_encoders: text_encoders
  vae: vae
YAML
status "{\"state\":\"loading\",\"selfStop\":${CL_SELF_STOP:-false},\"at\":$(date +%s)}"
/usr/bin/python3.12 /opt/comfyui-baked/main.py --listen 127.0.0.1 --port 8000 \
  --base-directory /clupiler/comfy --extra-model-paths-config /clupiler/models.yaml \
  --disable-all-custom-nodes --disable-api-nodes
fail "ComfyUI stopped"
