#!/usr/bin/env bash
# Creates the kind cluster used by the browser e2e tests, if it does not exist,
# and applies the test fixtures. Safe to run repeatedly.
set -euo pipefail

cd "$(dirname "$0")"

name=kube-client-web
context="kind-${name}"
issuer=https://127.0.0.1:5556/dex

# The API server only starts with the CA of the OpenID Connect provider in
# place, so it is made before the cluster. It is kept for the next cluster, in
# .oidc or in E2E_OIDC_DIR, which scripts/e2e-shared.sh sets to a directory
# outside the checkout so that one cluster serves every checkout of a machine.
# The serial file is named because LibreSSL, the openssl of macOS, otherwise
# writes it to the working directory as .srl, where git sees it.
oidc="${E2E_OIDC_DIR:-.oidc}"
mkdir -p "${oidc}"
oidc="$(cd "${oidc}" && pwd)"
if [ ! -f "${oidc}/tls.crt" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=kube-client-web e2e CA" \
    -keyout "${oidc}/ca.key" -out "${oidc}/ca.crt" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=dex" \
    -keyout "${oidc}/tls.key" -out "${oidc}/tls.csr" 2>/dev/null
  openssl x509 -req -in "${oidc}/tls.csr" -days 3650 \
    -CA "${oidc}/ca.crt" -CAkey "${oidc}/ca.key" \
    -CAserial "${oidc}/ca.srl" -CAcreateserial \
    -extfile <(printf 'subjectAltName=IP:127.0.0.1,DNS:localhost') \
    -out "${oidc}/tls.crt" 2>/dev/null
fi

if ! kind get clusters | grep -qx "${name}"; then
  # The node mounts the CA from where it is kept.
  replacement="$(printf '%s' "${oidc}/ca.crt" | sed 's/[\\&#]/\\&/g')"
  sed "s#hostPath: ./.oidc/ca.crt#hostPath: ${replacement}#" kind-config.yaml >"${oidc}/kind-config.yaml"
  if ! grep -Fqx "      - hostPath: ${oidc}/ca.crt" "${oidc}/kind-config.yaml"; then
    echo "Could not point the mount of the CA in kind-config.yaml at ${oidc}/ca.crt." >&2
    exit 1
  fi
  # Under e2e-vm (scripts/e2e-shared.sh), Docker and so the node are in a VM,
  # and the mount is made from the VM's files: without the CA there, at the
  # same path, Docker would mount an empty directory in its place.
  if [ -n "${E2E_VM_SSH_HOST:-}" ]; then
    ssh -o BatchMode=yes "${E2E_VM_SSH_HOST}" "sudo install -D -m 0644 /dev/stdin $(printf '%q' "${oidc}/ca.crt")" <"${oidc}/ca.crt"
  fi
  kind create cluster --config "${oidc}/kind-config.yaml" --wait 120s
fi

if ! kubectl --context "${context}" -n kube-system get pods -l component=kube-apiserver -o yaml |
  grep -q -- "--oidc-issuer-url=${issuer}"; then
  echo "The cluster was created before the tests needed OpenID Connect." >&2
  echo "Run 'pnpm e2e:down' and then 'pnpm e2e:up' again." >&2
  exit 1
fi
if ! docker exec "${name}-control-plane" cat /etc/kubernetes/oidc/ca.crt 2>/dev/null |
  cmp -s - "${oidc}/ca.crt"; then
  echo "The cluster trusts another OpenID Connect CA than ${oidc}/ca.crt." >&2
  echo "If it is the one that pnpm e2e:shared keeps, run the tests through pnpm e2e:shared." >&2
  echo "Otherwise it was made from another checkout: run 'pnpm e2e:down' and then 'pnpm e2e:up' again." >&2
  exit 1
fi

# The deployments of the demo (examples/demo/main.ts) run this image. It is
# put on the node here, where a failed pull can be tried again, so that the
# demo and its test do not depend on reaching the registry.
demo_image=registry.k8s.io/pause:3.10
node="${name}-control-plane"
if docker exec "${node}" crictl inspecti "${demo_image}" >/dev/null 2>&1; then
  echo "The node already has ${demo_image}"
else
  echo "Pulling ${demo_image} onto the node"
  for attempt in 1 2 3 4 5; do
    if docker exec "${node}" crictl pull "${demo_image}"; then
      break
    fi
    if [ "${attempt}" = 5 ]; then
      echo "Could not pull ${demo_image} onto the node." >&2
      exit 1
    fi
    sleep $((attempt * 5))
  done
fi

kubectl --context "${context}" apply -f crd.yaml -f rbac.yaml
kubectl --context "${context}" wait crd/widgets.e2e.kube-client-web.test --for=condition=Established --timeout=60s
kubectl --context "${context}" -n kube-system wait pod --all --for=condition=Ready --timeout=180s

kubectl --context "${context}" create namespace dex --dry-run=client -o yaml |
  kubectl --context "${context}" apply -f -
kubectl --context "${context}" -n dex create secret tls dex-tls \
  --cert="${oidc}/tls.crt" --key="${oidc}/tls.key" --dry-run=client -o yaml |
  kubectl --context "${context}" apply -f -
kubectl --context "${context}" apply -f dex.yaml
kubectl --context "${context}" -n dex rollout status deployment/dex --timeout=180s

# The API server's certificate is checked against the cluster's CA, which the
# kubeconfig holds.
ca="$(mktemp)"
trap 'rm -f "${ca}"' EXIT
kubectl config view --raw --minify --context "${context}" \
  -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' |
  base64 --decode >"${ca}"
if [ ! -s "${ca}" ]; then
  echo "The kubeconfig has no CA for ${context}." >&2
  exit 1
fi

# The API server looks for the provider again every few seconds until it finds
# it. Wait until it accepts a token, so that the tests do not have to.
echo "Waiting for the API server to accept tokens from ${issuer}"
for attempt in $(seq 1 60); do
  token="$(curl -fsS --cacert "${oidc}/ca.crt" "${issuer}/token" \
    -d grant_type=password -d client_id=kube-client-web \
    -d username=jane@example.com -d password=password \
    --data-urlencode "scope=openid email" 2>/dev/null |
    sed -n 's/.*"id_token":"\([^"]*\)".*/\1/p' || true)"
  if [ -n "${token}" ]; then
    status="$(curl -sS --cacert "${ca}" -o /dev/null -w '%{http_code}' \
      -H "Authorization: Bearer ${token}" https://127.0.0.1:6443/version || true)"
    if [ "${status}" = 200 ]; then
      exit 0
    fi
  fi
  sleep 2
done
echo "The API server does not accept tokens from ${issuer} (last status: ${status:-no token})." >&2
kubectl --context "${context}" -n dex logs deployment/dex --tail=50 >&2 || true
exit 1
