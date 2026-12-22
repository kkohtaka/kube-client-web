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
# VM and runs the tests. The VM is deleted afterwards, also on failure.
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

# E2E_SLEEP_VM tells guest.sh that it is in the VM made for it.
"${e2e_vm}" ssh "${E2E_VM_RUN}" 'cd ~/checkout && E2E_SLEEP_VM=1 ./e2e/sleep/guest.sh'
