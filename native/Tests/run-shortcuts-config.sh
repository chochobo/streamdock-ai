#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
TEMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/streamdock-shortcuts-config.XXXXXX")
trap 'rm -rf "$TEMP_DIR"' EXIT HUP INT TERM
xcrun swiftc -parse-as-library "$ROOT/native/App/ShortcutsConfig.swift" "$ROOT/native/Tests/ShortcutsConfigTests.swift" -o "$TEMP_DIR/test"
node "$ROOT/native/Tests/shortcut-url-corpus.mjs" > "$TEMP_DIR/url-corpus.json"
# Tests write only inside their own temporary folder, never to ~/.config.
"$TEMP_DIR/test" "$ROOT/test/fixtures/shortcut-items.json" "$TEMP_DIR/work" "$TEMP_DIR/url-corpus.json" "$ROOT/test/fixtures/shortcut-placement.json"
