#!/bin/sh
# Stands in for desktop/set-run-level.ps1 in test/gate-manage.test.js (BUNSHIN_SET_RUN_LEVEL_CMD):
# same arguments (-Elevated <0|1>), one JSON line on stdout, exit code. It lives in the repo
# rather than a temp dir because /tmp may be mounted noexec.
# FAKE_RUN_LEVEL_LOG: file that gets one line per call; when "<that file>.fail" exists the
# call fails the way the real script does without the rights to change the task.
echo "$*" >> "$FAKE_RUN_LEVEL_LOG"
if [ -f "$FAKE_RUN_LEVEL_LOG.fail" ]; then
  echo '{"ok":false,"error":"Run this from an elevated session."}'
  exit 1
fi
if [ "$2" = 1 ]; then
  echo '{"ok":true,"runLevel":"Highest"}'
else
  echo '{"ok":true,"runLevel":"Limited"}'
fi
