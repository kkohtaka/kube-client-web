#!/usr/bin/env bash
# Runs on this machine what CI runs for a pull request, so that a push does
# not fail its first run. Run it from the root of a checkout, on the commit to
# be pushed:
#
#   pnpm ci:local                 all of it
#   pnpm ci:local --no-e2e        without the e2e job, which needs Docker
#   pnpm ci:local --allow-dirty   with uncommitted changes, which CI does not
#                                 see and which shift the lines that
#                                 untested-lines names
#
# CI_LOCAL_BASE names the base of the pull request, origin/main unless set.
#
# What it runs, and from where:
#   install   pnpm install --frozen-lockfile (CI: every job)
#   check     the steps of the check job in ci.yml
#   size      .github/scripts/pr-size.sh against the base (Pull request size);
#             over the limit it fails the run but does not stop it, since the
#             large-change label can let the pull request through
#   untested  .github/scripts/untested-lines.sh against the base (Untested
#             lines); it only reports, as in CI
#   e2e       the steps of the e2e job in ci.yml, on the kind cluster
#
# Not here: the Dev container workflow (it builds the container), Mutation
# testing and Real browsers (neither runs for a pull request), and the
# large-change label, which only the person who merges adds.
#
# The e2e job needs Docker, kind and kubectl, and Chromium, Firefox and WebKit
# with their system libraries; E2E_BROWSERS=chromium,firefox leaves out a
# browser the machine cannot start, which then goes under "Not verified".
# Where it runs is decided by e2e_mode in scripts/e2e-shared.sh. With a
# Docker daemon here, it runs on the kind cluster that that script keeps for
# every checkout of the machine, and holds its lock, so runs on one machine
# take turns. Without one, it runs in a throwaway VM that e2e-vm makes for
# this run, on a cluster made there; the VM forwards the same fixed ports, so
# it holds the same lock. With neither, it is skipped with a warning,
# and the summary says so: put that under "Not verified".
set -euo pipefail

self=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
e2e=auto
allow_dirty=no
for arg in "$@"; do
  case "$arg" in
  --no-e2e) e2e=no ;;
  --allow-dirty) allow_dirty=yes ;;
  -h | --help)
    sed -n '2,/^set -euo/p' "$self" | sed -e '$d' -e 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "unknown argument: $arg (see --help)" >&2
    exit 2
    ;;
  esac
done

cd "$(git rev-parse --show-toplevel)"
. scripts/e2e-shared.sh
if [ "$e2e" = auto ]; then
  e2e_with_docker_group "$self" "$@"
fi

ran=()
skipped=()
failed=()

step() {
  local name=$1
  shift
  echo
  echo "=== ${name}: $*"
  if "$@"; then
    ran+=("$name")
  else
    failed+=("$name")
    summary
    exit 1
  fi
}

# Like step, but a failure does not stop the run; the run still fails.
soft_step() {
  local name=$1
  shift
  echo
  echo "=== ${name}: $*"
  if "$@"; then
    ran+=("$name")
  else
    failed+=("$name")
  fi
}

summary() {
  echo
  echo "=== Summary"
  [ ${#ran[@]} -eq 0 ] || printf '  passed   %s\n' "${ran[@]}"
  [ ${#failed[@]} -eq 0 ] || printf '  FAILED   %s\n' "${failed[@]}"
  [ ${#skipped[@]} -eq 0 ] || printf '  skipped  %s\n' "${skipped[@]}"
  if [ -n "$(git status --porcelain)" ]; then
    echo "  warning  the working tree has uncommitted changes; CI sees only what is committed"
  fi
}

if [ "$allow_dirty" = no ] && [ -n "$(git status --porcelain)" ]; then
  echo "The working tree has uncommitted changes, which CI does not see." >&2
  echo "Commit them first, or pass --allow-dirty." >&2
  git status --short >&2
  exit 1
fi

if [ "$(node --version | sed -e 's/^v//' -e 's/\..*//')" != "$(cut -d. -f1 .node-version)" ]; then
  echo "Node $(node --version) is not the $(cat .node-version) of .node-version, which CI uses." >&2
  exit 1
fi

step install pnpm install --frozen-lockfile

step lint pnpm lint
step typecheck pnpm typecheck
step test:coverage pnpm test:coverage
step build pnpm build
step check:package pnpm check:package
step demo:build pnpm demo:build

# The pull request's base. A failed fetch leaves the copy there is.
base=${CI_LOCAL_BASE:-origin/main}
if [ -z "${CI_LOCAL_BASE:-}" ]; then
  git fetch --quiet origin main || echo "Could not fetch origin/main; comparing with the local copy." >&2
fi
if ! git rev-parse --verify --quiet "${base}^{commit}" >/dev/null; then
  echo "The base ${base} is not a commit here; set CI_LOCAL_BASE." >&2
  failed+=("size and untested-lines (no base ${base})")
  summary
  exit 1
fi
soft_step size .github/scripts/pr-size.sh "$base" HEAD
step untested-lines.test .github/scripts/untested-lines.test.sh
step untested-lines .github/scripts/untested-lines.sh "$base" HEAD

if [ "$e2e" = auto ]; then
  e2e=$(e2e_mode)
fi
if [ "$e2e" = none ]; then
  echo
  echo "warning: no Docker daemon this user can reach, and no e2e-vm; skipping the e2e job." >&2
  e2e=no
  skipped+=("e2e (no Docker)")
elif [ "$e2e" = no ]; then
  skipped+=("e2e (--no-e2e)")
fi

if [ "$e2e" != no ]; then
  # Without --with-deps, which needs root: a missing system library shows as
  # a browser that fails to start.
  if ! browsers=$(node --input-type=module -e \
    'const { selectedBrowsers } = await import("./e2e/browsers.ts"); console.log(selectedBrowsers().join(" "))'); then
    failed+=("e2e (E2E_BROWSERS)")
    summary
    exit 1
  fi
  read -ra browsers <<<"$browsers"
  step playwright pnpm exec playwright install "${browsers[@]}"
  if [ -n "${E2E_BROWSERS:-}" ]; then
    skipped+=("browsers other than ${browsers[*]} (E2E_BROWSERS)")
  fi

  case "$e2e" in
  local)
    e2e_lock
    trap e2e_restore EXIT
    step e2e:prepare e2e_prepare
    ;;
  vm)
    e2e_lock
    trap e2e_vm_down EXIT
    step e2e:vm e2e_vm_up
    ;;
  esac
  step e2e:up pnpm e2e:up
  step test:e2e pnpm test:e2e
  step test:oidc pnpm test:oidc
  step test:demo pnpm test:demo
  step test:e2e:faults pnpm test:e2e:faults
fi

summary
[ ${#failed[@]} -eq 0 ]
