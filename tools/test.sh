#!/bin/sh
# Every suite: the page's engine, the REAPER scripts' Lua, the two against each other,
# the REAPER windows in the mock, and the page in Chromium. All of them run even if one fails;
# a failure prints that suite's whole output, and the script ends with an error.
cd "$(dirname "$0")/.." || exit 1
log=$(mktemp) || exit 1
trap 'rm -f "$log"' EXIT
failed=""
suite() {
  name="$1"; shift
  echo "== $name"
  if "$@" >"$log" 2>&1; then tail -1 "$log"; else cat "$log"; failed="$failed
  $name"; fi
}
page() { node tools/build.js && NODE_PATH=$(npm root -g) node tests/ui_test.js; }
suite "engine"         node tests/run_tests.js
suite "lua"            lua5.4 tests/lua/test_fix.lua
suite "maps"           lua5.4 tests/lua/test_maps.lua
suite "lua vs engine"  node tests/lua_parity.js
suite "Mac app bridge" node tests/bridge_test.js
suite "REAPER windows" lua5.4 tests/lua/test_scripts.lua
suite "page"           page
if [ -n "$failed" ]; then echo "FAILED:$failed"; exit 1; fi
echo "Every suite passed."
