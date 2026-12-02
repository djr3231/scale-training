#!/usr/bin/env bash
# Build all service images.
#   TAG=1.2.3 REGISTRY=123456789.dkr.ecr.eu-west-1.amazonaws.com/scale-training ./scripts/build-images.sh
#   EXTRA_CA_CERT=/path/to/corp-ca.pem ./scripts/build-images.sh    # behind a TLS-inspecting proxy
#   PUSH=1 ...                                                        # also push
set -euo pipefail
cd "$(dirname "$0")/.."

REGISTRY="${REGISTRY:-scale-training}"
TAG="${TAG:-local}"
SERVICES="${SERVICES:-gateway catalog orders payments notifications}"

secret_args=()
if [[ -n "${EXTRA_CA_CERT:-}" ]]; then
  secret_args=(--secret "id=ca,src=${EXTRA_CA_CERT}")
fi

for svc in $SERVICES; do
  echo ">> building ${REGISTRY}/${svc}:${TAG}"
  docker build "${secret_args[@]}" --build-arg "SERVICE=${svc}" -t "${REGISTRY}/${svc}:${TAG}" .
  if [[ "${PUSH:-0}" == "1" ]]; then
    docker push "${REGISTRY}/${svc}:${TAG}"
  fi
done
