#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
TEMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/streamdock-volume-step.XXXXXX")
trap 'rm -rf "$TEMP_DIR"' EXIT HUP INT TERM
swiftc -swift-version 5 -parse-as-library "$ROOT/native/Volume/VolumeStep.swift" "$ROOT/native/Tests/VolumeStepTests.swift" -o "$TEMP_DIR/test"
"$TEMP_DIR/test"

# The real tool in serve mode, with commands that change nothing: `step -0` reads the level
# (or reports a missing/absent output on a machine without one), bad lines answer "invalid".
swiftc -O -swift-version 5 "$ROOT/native/Volume/VolumeStep.swift" "$ROOT/native/Volume/main.swift" \
  -o "$TEMP_DIR/streamdock-volume" -framework CoreAudio -framework AudioToolbox
answers=$(printf 'step -0\nbogus\nstep 101\n' | "$TEMP_DIR/streamdock-volume" serve)
first=$(printf '%s\n' "$answers" | sed -n 1p)
case "$first" in
  [0-9]|[0-9][0-9]|100|"missing value"|error) ;;
  *) echo "unexpected step answer: $first" >&2; exit 1 ;;
esac
[ "$(printf '%s\n' "$answers" | sed -n 2,3p | tr '\n' ' ')" = "invalid invalid " ] || { echo "bad lines must answer invalid: $answers" >&2; exit 1; }
if "$TEMP_DIR/streamdock-volume" step 6x 2>/dev/null; then echo "bad arguments must fail" >&2; exit 1; fi
echo "Volume tool serve tests passed"
