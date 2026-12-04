#!/bin/sh
# Stand-in `ldd` for test/install-sh.test.js, used through a symlink named `ldd` (a symlink works
# even where the temp directory is mounted noexec). `ldd --version` prints FAKE_LDD_OUTPUT the way
# musl's ldd does (on stderr, exit status 1) or glibc's does (on stdout, status 0).
case "${FAKE_LDD_OUTPUT:-}" in
  *musl*) printf '%s\n' "$FAKE_LDD_OUTPUT" >&2; exit 1 ;;
  *) printf '%s\n' "${FAKE_LDD_OUTPUT:-ldd (GNU libc) 2.39}"; exit 0 ;;
esac
