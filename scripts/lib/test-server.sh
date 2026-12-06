#!/usr/bin/env bash

start_test_server() {
  test_server_log="$RUNNER_TEMP/test-server.log"
  node scripts/test-tooling-sweep-server.mjs > "$test_server_log" 2>&1 &
  test_server_pid=$!
  trap 'stop_test_server failed' EXIT
  for _ in {1..180}; do
    if curl --fail --silent "$BASE_URL" > /dev/null; then
      break
    fi
    kill -0 "$test_server_pid"
    sleep 1
  done
  curl --fail --silent "$BASE_URL" > /dev/null
}

stop_test_server() {
  trap - EXIT
  kill "$test_server_pid" 2> /dev/null || true
  wait "$test_server_pid" || true
  if [ "${1-}" = failed ] && [ -s "$test_server_log" ]; then
    { echo "The test server's output:"; cat -- "$test_server_log"; } || true
  fi
}
