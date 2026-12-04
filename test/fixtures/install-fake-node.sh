#!/bin/sh
# Stand-in `node` for test/install-sh.test.js, used through a symlink named `node` (a symlink
# works even where the temp directory is mounted noexec). It reports FAKE_NODE_VERSION for
# `-v` and otherwise runs the real Node given in FAKE_NODE_REAL.
case "${1:-}" in
  -v|--version) printf '%s\n' "${FAKE_NODE_VERSION:-v0.0.0}"; exit 0 ;;
esac
exec "${FAKE_NODE_REAL:?FAKE_NODE_REAL is not set}" "$@"
