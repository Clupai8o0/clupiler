# CPU pod: puts one exact model version on the network volume, checks it, and waits to be removed.
status '{"state":"starting"}'
if python3 /clupiler/lease.py prove; then export CL_SELF_STOP=true; else export CL_SELF_STOP=false; fi
for attempt in 1 2 3; do
  pip install --quiet --no-cache-dir --root-user-action=ignore huggingface_hub==2.9.0 hf_xet==1.8.2 && break
  sleep 10
done
fetch
# Clupiler reads the result and removes the pod. If it is gone, the pod ends itself.
sleep 600
