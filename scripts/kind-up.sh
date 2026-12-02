#!/usr/bin/env bash
# Full local Kubernetes deploy: kind cluster -> images -> dependencies -> Helm release.
# Requires: docker, kind, kubectl, helm.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=scale-training
NS=scale-training
SERVICES="gateway catalog orders payments notifications"

if ! kind get clusters | grep -qx "$CLUSTER"; then
  kind create cluster --config infra/k8s/kind-cluster.yaml
fi
kubectl config use-context "kind-$CLUSTER" >/dev/null

# metrics-server is needed by the HorizontalPodAutoscaler (kind does not ship it).
if ! kubectl -n kube-system get deploy metrics-server >/dev/null 2>&1; then
  kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.7.2/components.yaml
  kubectl -n kube-system patch deploy metrics-server --type=json \
    -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
fi

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then ./scripts/build-images.sh; fi
for svc in $SERVICES; do kind load docker-image "scale-training/${svc}:local" --name "$CLUSTER"; done

# Optional: pre-load third-party images (offline / behind a TLS-inspecting proxy / faster).
if [[ "${PRELOAD_DEPS:-0}" == "1" ]]; then
  for img in postgres:16-alpine redis:7.4-alpine redpandadata/redpanda:v24.3.18 registry.k8s.io/metrics-server/metrics-server:v0.7.2; do
    docker image inspect "$img" >/dev/null 2>&1 || docker pull "$img"
    kind load docker-image "$img" --name "$CLUSTER"
  done
fi

kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "$NS" apply -f infra/k8s/local-deps.yaml
kubectl -n "$NS" rollout status statefulset/postgres --timeout=180s
kubectl -n "$NS" rollout status statefulset/redpanda --timeout=180s
kubectl -n "$NS" rollout status deploy/redis --timeout=120s

helm upgrade --install scale-training infra/helm/scale-training \
  -n "$NS" -f infra/helm/scale-training/values-local.yaml --wait --timeout 5m

kubectl -n "$NS" get pods -o wide
echo
echo "Gateway:  kubectl -n $NS port-forward svc/gateway 8080:3000"
