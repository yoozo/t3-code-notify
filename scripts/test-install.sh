#!/bin/sh
# Run from a checkout on macOS or Linux. The Git installation uses committed HEAD.
set -eu
repo=$(git rev-parse --show-toplevel)
commit=$(git -C "$repo" rev-parse HEAD)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
work=$(pwd -P)

check_install() {
  prefix="$work/$1"
  npm install --global --prefix "$prefix" "$2"
  cli="$prefix/bin/t3-reminder"
  "$cli" --help | grep -F 'configure'
  data="$work/$1-data"
  result=0
  T3_NOTIFY_DATA_DIR="$data" "$cli" status > status.log 2>&1 || result=$?
  test "$result" -eq 1
  grep -F '尚未配置' status.log
  npm uninstall --global --prefix "$prefix" @yoozo/t3-reminder
  test ! -e "$cli"
  test ! -L "$cli"
  test ! -e "$data/config.json"
}

git clone --quiet --bare "$repo" source.git
mkdir git-package
(cd git-package && npm pack "git+file://$work/source.git#$commit")
check_install git "$work"/git-package/yoozo-t3-reminder-*.tgz
(cd "$repo" && npm pack --pack-destination "$work")
set -- "$work"/yoozo-t3-reminder-*.tgz
tar -tzf "$1" > contents
if grep -Ev '^package/(package\.json|README\.md|templates\.example\.yaml|dist/[^[:space:]]+\.js)$' contents; then
  echo "Unexpected file in npm package" >&2
  exit 1
fi
check_install tarball "$1"
