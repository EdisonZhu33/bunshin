#!/bin/sh
# ssh without any user or system config: tests against a throwaway local sshd must not read
# ~/.ssh/config (and ssh must not create ~/.ssh). Selected with BUNSHIN_SSH.
# BUNSHIN_TEST_SSH_CONFIG=<file>: use that file as the only config instead (a test that needs
# to show what a user's own config can and cannot change).
exec ssh -F "${BUNSHIN_TEST_SSH_CONFIG:-/dev/null}" "$@"
