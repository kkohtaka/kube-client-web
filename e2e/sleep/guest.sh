#!/usr/bin/env bash
# Runs inside the VM that e2e/sleep/run.sh makes, from the copy of the
# checkout there; nowhere else. Installs what the tests need, which the VM's
# image does not have, and runs them:
#
#   Node        the newest release of the major line in .node-version
#   pnpm        the version in package.json's packageManager
#   Chromium    Playwright's build, with its system libraries (apt, sudo)
#   Firefox     Mozilla's latest release, with the latest geckodriver: the
#               real browser, as in the real project (e2e/real/firefox.ts)
#
# The VM is thrown away afterwards, so everything goes to its home directory
# and its system without asking.
set -euo pipefail

if [ "${E2E_SLEEP_VM:-}" != 1 ] || ! systemd-detect-virt --quiet --vm || [ ! -e /sys/power/pm_test ]; then
  echo "Only for the VM that e2e/sleep/run.sh makes; run that instead." >&2
  exit 2
fi
if [ "$(uname -m)" != x86_64 ]; then
  echo "Only for x86-64: the downloads below are for it, not for $(uname -m)." >&2
  exit 2
fi
# The tests leave the suspend test mode on, which would make any later
# suspend a test one.
trap 'echo none | sudo -n tee /sys/power/pm_test >/dev/null || true' EXIT

tools="${HOME}/tools"
mkdir -p "${tools}/bin"
export PATH="${tools}/bin:${tools}/node/bin:${PATH}"

echo "=== Node $(cat .node-version).x"
dist="https://nodejs.org/dist/latest-v$(cat .node-version).x"
tarball=$(curl -fsSL "${dist}/SHASUMS256.txt" | grep -E ' node-v[0-9.]+-linux-x64\.tar\.xz$')
curl -fsSL -o "${tools}/node.tar.xz" "${dist}/${tarball##* }"
(cd "${tools}" && echo "${tarball%% *}  node.tar.xz" | sha256sum -c --quiet)
mkdir -p "${tools}/node"
tar -xJf "${tools}/node.tar.xz" -C "${tools}/node" --strip-components=1
node --version

echo "=== pnpm"
npm install --global --silent --prefix "${tools}/node" \
  "pnpm@$(node -p 'require("./package.json").packageManager.split("@")[1]')"
pnpm install --frozen-lockfile

echo "=== Chromium"
pnpm exec playwright install --with-deps chromium

echo "=== Firefox and geckodriver"
# Firefox needs the same kind of system libraries as Playwright's build of it.
pnpm exec playwright install-deps firefox
# The latest release, as the Real browsers workflow uses the release users
# got that week; its version goes in the log.
firefox_url=$(curl -fsSI "https://download.mozilla.org/?product=firefox-latest-ssl&os=linux64&lang=en-US" |
  sed -n 's|^location: \(.*\)|\1|ip' | tr -d '\r')
firefox_file=${firefox_url#*/pub/firefox/releases/}
curl -fsSL -o "${tools}/firefox.tar.xz" "${firefox_url}"
sum=$(curl -fsSL "${firefox_url%%/linux-*}/SHA256SUMS" | grep " ${firefox_file#*/}$")
(cd "${tools}" && echo "${sum%% *}  firefox.tar.xz" | sha256sum -c --quiet)
tar -xf "${tools}/firefox.tar.xz" -C "${tools}"
ln -sf "${tools}/firefox/firefox" "${tools}/bin/firefox"
latest=$(curl -fsSI https://github.com/mozilla/geckodriver/releases/latest |
  sed -n 's|^location: .*/tag/\(v[0-9.]*\).*|\1|ip' | tr -d '\r')
curl -fsSL "https://github.com/mozilla/geckodriver/releases/download/${latest}/geckodriver-${latest}-linux64.tar.gz" |
  tar -xzf - -C "${tools}/bin"
firefox --version
geckodriver --version | sed -n 1p

echo "=== The tests"
# Lets the tests put this machine to sleep; they refuse to without it.
export E2E_SLEEP_GUEST=1
pnpm exec vitest run --project sleep
