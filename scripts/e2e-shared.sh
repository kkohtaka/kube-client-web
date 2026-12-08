#!/usr/bin/env bash
# Runs the e2e tests against one kind cluster that every checkout of this
# machine shares and that is kept between runs, instead of one made per
# checkout. Run it from a checkout:
#
#   scripts/e2e-shared.sh                    make or check the cluster, as e2e:up
#   scripts/e2e-shared.sh pnpm test:e2e      then run a command against it
#
# pnpm ci:local does the same for its e2e job.
#
# The cluster's name and ports are fixed, so a run holds a lock (flock) from
# before it looks at the cluster until it has put it back in order, and
# another run waits for it. The CA that the API server trusts for OpenID
# Connect is kept beside the lock, not in the checkout, so that a cluster made
# from one checkout works from another. Both are in KUBE_CLIENT_WEB_E2E_DIR,
# by default kube-client-web-e2e under XDG_DATA_HOME (~/.local/share).
#
# Before the run it starts the node if it was stopped, makes the cluster anew
# if it was made from a checkout with a CA of its own or does not recover, and
# after the run it waits for the API server, which the fault tests stop, to
# answer again.
#
# If this user reaches Docker only through the docker group, which the session
# has not taken up yet, it runs itself again under `sg docker`.
#
# Sourced, it only defines the functions, for scripts/ci-local.sh.
set -euo pipefail

e2e_cluster=kube-client-web
e2e_node="${e2e_cluster}-control-plane"
e2e_context="kind-${e2e_cluster}"
e2e_dir="${KUBE_CLIENT_WEB_E2E_DIR:-${XDG_DATA_HOME:-${HOME}/.local/share}/kube-client-web-e2e}"
mkdir -p "${e2e_dir}"
# Absolute, since cluster-up.sh works from e2e/.
e2e_dir="$(cd "${e2e_dir}" && pwd)"

# Runs the command line given, which starts with the script, again with the
# docker group when Docker cannot be reached without it but can with it. Only
# for a member of the group, for whom sg asks no password.
e2e_with_docker_group() {
  if docker info >/dev/null 2>&1 || [ -n "${E2E_DOCKER_GROUP:-}" ] ||
    ! command -v sg >/dev/null ||
    ! getent group docker | cut -d: -f4 | tr , '\n' | grep -qx "$(id -un)" ||
    ! sg docker -c 'docker info' >/dev/null 2>&1; then
    return 0
  fi
  echo "Docker answers only with the docker group; running again under sg docker." >&2
  export E2E_DOCKER_GROUP=1
  exec sg docker -c "$(printf '%q ' "$@")"
}

# Takes the lock on file descriptor 9, and on 8 the one that pnpm ci:local
# took before this script, which checkouts on older commits still take. The
# caller keeps both open until it exits. Waits while another run holds one.
e2e_lock() {
  if ! command -v flock >/dev/null; then
    echo "warning: no flock here; nothing keeps another run off the cluster." >&2
    return 0
  fi
  local old_lock="${XDG_RUNTIME_DIR:-/tmp}/kube-client-web-e2e.lock"
  exec 9>"${e2e_dir}/lock" 8>"${old_lock}"
  local fd lock
  for fd in 9 8; do
    lock="${e2e_dir}/lock"
    [ "${fd}" = 9 ] || lock="${old_lock}"
    if ! flock --nonblock "${fd}"; then
      echo "Another e2e run holds ${lock}; waiting for it." >&2
      flock "${fd}"
      echo "Took ${lock}." >&2
    fi
  done
}

e2e_cluster_exists() {
  kind get clusters 2>/dev/null | grep -qx "${e2e_cluster}"
}

# Returns once the API server answers /readyz, or fails after the seconds
# given.
e2e_wait_ready() {
  local deadline=$((SECONDS + $1))
  until kubectl --context "${e2e_context}" get --raw /readyz >/dev/null 2>&1; do
    if [ "${SECONDS}" -ge "${deadline}" ]; then
      return 1
    fi
    sleep 2
  done
}

# Brings an existing cluster back to an API server that answers: starts the
# node if it was stopped, waits, and restarts the kubelet, which restarts the
# API server, if waiting is not enough.
e2e_heal() {
  e2e_cluster_exists || return 0
  if [ "$(docker inspect -f '{{.State.Running}}' "${e2e_node}" 2>/dev/null)" != true ]; then
    echo "Starting the stopped node ${e2e_node}." >&2
    docker start "${e2e_node}" >/dev/null || return 1
  fi
  e2e_wait_ready 120 && return 0
  echo "The API server does not answer; restarting the kubelet." >&2
  docker exec "${e2e_node}" systemctl restart kubelet || return 1
  e2e_wait_ready 120
}

# Before a run: points cluster-up.sh at the shared CA and leaves either no
# cluster or one that trusts that CA and answers.
e2e_prepare() {
  export E2E_OIDC_DIR="${e2e_dir}/oidc"
  e2e_cluster_exists || return 0
  if ! e2e_heal; then
    echo "The kind cluster does not recover; making it anew." >&2
  elif [ -f "${E2E_OIDC_DIR}/ca.crt" ] &&
    docker exec "${e2e_node}" cat /etc/kubernetes/oidc/ca.crt 2>/dev/null |
    cmp -s - "${E2E_OIDC_DIR}/ca.crt"; then
    echo "Reusing the kind cluster ${e2e_cluster}." >&2
    return 0
  else
    echo "The kind cluster was made with another OpenID Connect CA; making it anew." >&2
  fi
  kind delete cluster --name "${e2e_cluster}"
}

# After a run: leaves the cluster answering for the next one.
e2e_restore() {
  if ! e2e_heal; then
    echo "warning: the API server of the kind cluster does not answer; the next run makes it anew." >&2
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  e2e_with_docker_group "${self}" "$@"
  cd "$(git rev-parse --show-toplevel)"
  e2e_lock
  trap e2e_restore EXIT
  e2e_prepare
  ./e2e/cluster-up.sh
  if [ $# -gt 0 ]; then
    "$@"
  fi
fi
