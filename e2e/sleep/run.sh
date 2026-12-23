#!/usr/bin/env bash
# Runs the sleep and wake tests (e2e/sleep/*.test.ts) in a throwaway VM that
# e2e-vm makes, on the local dev machine only: the tests put the machine they
# run on to sleep, so the browser, the test runner and the cluster all have to
# be in the VM. Run it from a checkout, with e2e-vm on the PATH:
#
#   e2e/sleep/run.sh
#
# It makes the VM and the kind cluster there as pnpm ci:local does (and takes
# the same lock, since the VM forwards the same fixed ports), copies the
# checkout's files and the cluster's kubeconfig into the VM, and runs
# e2e/sleep/guest.sh there, which installs Node, Chromium and Firefox in the
# VM and runs the tests. The VM is deleted afterwards, also on failure. It
# takes about half an hour: one case sleeps, in each browser, for a minute
# longer than Dex's ID token lives.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
. scripts/e2e-shared.sh

if [ "$(e2e_mode)" = in-vm ]; then
  echo "Run this on the machine that has e2e-vm, not inside a VM of it." >&2
  exit 2
fi
export KUBE_CLIENT_WEB_E2E_VM="${KUBE_CLIENT_WEB_E2E_VM:-e2e-vm}"
e2e_vm="$(e2e_vm_command)"

e2e_lock
trap e2e_vm_down EXIT
e2e_vm_up
./e2e/cluster-up.sh

# The files of the working tree that git knows or would add, without
# node_modules and other ignored files; the VM installs its own.
git ls-files -z --cached --others --exclude-standard |
  tar --null --ignore-failed-read -T - -czf - |
  "${e2e_vm}" ssh "${E2E_VM_RUN}" 'rm -rf ~/checkout && mkdir ~/checkout && tar -xzf - -C ~/checkout'
# The cluster's API server listens on 127.0.0.1:6443 in the VM too, so the
# kubeconfig works there as it is.
kubectl config view --minify --flatten --context kind-kube-client-web |
  "${e2e_vm}" ssh "${E2E_VM_RUN}" 'mkdir -p ~/.kube && cat > ~/.kube/config'

# guest.sh runs detached in the VM, and this shell follows its log over a
# new connection every few seconds: e2e-vm's ssh gives up a connection after
# a minute without an answer, and the VM sleeps for longer than the ID token
# lives. E2E_SLEEP_VM tells guest.sh that it is in the VM made for it.
# E2E_VM_SSH_HOST, and the ssh on the PATH that reaches it, come from the
# env file of e2e-vm that e2e_vm_up sources (scripts/e2e-shared.sh).
vm_ssh=(ssh -n -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5
  -o ServerAliveCountMax=3 "${E2E_VM_SSH_HOST:?e2e-vm did not say how to reach the VM}")
"${vm_ssh[@]}" 'cd ~/checkout && rm -f ~/sleep.log ~/sleep.status && {
  E2E_SLEEP_VM=1 setsid nohup sh -c "./e2e/sleep/guest.sh; echo \$? >~/sleep.status" \
    >~/sleep.log 2>&1 </dev/null & }'
chunk=$(mktemp)
trap 'rm -f "${chunk}" "${chunk}.err"; e2e_vm_down' EXIT
offset=0
deadline=$((SECONDS + 90 * 60))
reached=${SECONDS}
for (( ; ; )); do
  # What the log gained since the last look. While the VM sleeps it cannot
  # be reached, but not for much longer than the longest sleep.
  if "${vm_ssh[@]}" "tail -c +$((offset + 1)) ~/sleep.log" >"${chunk}" 2>"${chunk}.err"; then
    reached=${SECONDS}
  elif [ $((SECONDS - reached)) -gt $((20 * 60)) ]; then
    echo "The VM could not be reached for 20 minutes:" >&2
    cat "${chunk}.err" >&2
    exit 1
  fi
  cat "${chunk}"
  offset=$((offset + $(wc -c <"${chunk}")))
  if status=$("${vm_ssh[@]}" 'cat ~/sleep.status' 2>/dev/null) && [ -n "${status}" ]; then
    # The rest of the log, if it can still be had; the status is what counts.
    "${vm_ssh[@]}" "tail -c +$((offset + 1)) ~/sleep.log" || true
    exit "${status}"
  fi
  if [ "${SECONDS}" -gt "${deadline}" ]; then
    echo "The tests in the VM did not end within 90 minutes." >&2
    exit 1
  fi
  sleep 5
done
