#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$(realpath "$0")")/.."
expected_starts=2
payload_size=1048576
work="$(mktemp -d)"
touch "$work/servers"
cleanup() {
  local pid
  while read -r pid; do
    kill "$pid" 2> /dev/null || true
  done < "$work/servers"
  rm -rf -- "${work:?}"
}
trap cleanup EXIT
wrong=0
checked=0

mkdir "$work/bin"
cat > "$work/server.mjs" << 'EOF'
import fs from "node:fs";
process.stdout.write("started process stdout marker\n", () => {
  process.stderr.write("started process stderr marker\n", () => {
    fs.writeFileSync(process.env.SERVER_READY, String(process.pid));
  });
});
setTimeout(() => {}, 300_000);
EOF
printf '#!/usr/bin/env bash\nexec %q %q\n' "$(command -v node)" "$work/server.mjs" > "$work/bin/node"
chmod +x "$work/bin/node"
head -c "$payload_size" /dev/zero > "$work/payload"

fail() {
  wrong=$((wrong + 1))
  printf '%s\n' "$1" >&2
}

starts=()
preludes=()
places=()
sources=()
collect() {
  local file="$1" line number=0 prelude="" sourced
  while IFS= read -r line; do
    number=$((number + 1))
    if [[ "$line" =~ (^|[[:space:]])run:([[:space:]]|$) ]]; then
      prelude=""
    elif [[ "$line" =~ ^[[:space:]]*(source|\.)[[:space:]]+(scripts/[^[:space:]]+)[[:space:]]*$ ]]; then
      sourced="${BASH_REMATCH[2]}"
      if [ ! -f "$sourced" ]; then
        fail "$file:$number sources $sourced, which is not in the repository."
      elif [[ " ${sources[*]} " != *" $sourced "* ]]; then
        sources+=("$sourced")
      fi
    elif [[ "$line" =~ (^|[^&])\&[[:space:]]*$ ]]; then
      starts+=("${line#"${line%%[![:space:]]*}"}")
      preludes+=("$prelude")
      places+=("$file:$number")
    elif [[ "$line" =~ ^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*\+?= ]] && [[ "$line" != *'$('* && "$line" != *'`'* ]]; then
      prelude+="$line"$'\n'
    fi
  done < "$file"
}

blocked() {
  local comm stat wchan=0
  read -r comm < "/proc/$1/comm" || return 1
  read -r stat < "/proc/$1/stat" || return 1
  read -r wchan < "/proc/$1/wchan" || true
  stat="${stat##*) }"
  [ "$comm" = cat ] && [ "${stat%% *}" = S ] && [[ "$wchan" == 0 || "$wchan" == pipe* ]]
}

slow_reader() {
  exec < "$1"
  until [ -e "$3" ]; do sleep 0.01; done
  cat > "$2"
}

step() {
  local dir="$1" fd="$2" prelude="$3" start="$4" server writer status=0 tries=0
  cd "$dir"
  export PATH="$work/bin:$PATH" RUNNER_TEMP="$dir/temp" SERVER_READY="$dir/ready"
  eval "$prelude"
  eval "$start"
  server=$!
  echo "$server" >> "$work/servers"
  until [ -e "$SERVER_READY" ]; do
    if ! kill -0 "$server" 2> /dev/null; then
      echo "the stand-in exited before it was ready" > "$dir/problem"
      return 0
    fi
    sleep 0.05
  done
  cat "$work/payload" 3>&"$fd" >&3 2> "$dir/writer.err" 3>&- &
  writer=$!
  echo exited > "$dir/gate"
  while kill -0 "$writer" 2> /dev/null; do
    if blocked "$writer"; then
      echo blocked > "$dir/gate"
      break
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 3000 ]; then
      echo "neither blocked nor failed in 30 seconds" > "$dir/gate"
      break
    fi
    sleep 0.01
  done
  touch "$dir/go"
  wait "$writer" || status=$?
  echo "$status" > "$dir/writer.status"
  kill "$server" 2> /dev/null || true
  wait "$server" 2> /dev/null || true
}

check_stream() {
  local place="$1" prelude="$2" start="$3" fd="$4" stream=stdout dir out_reader err_reader gate status received marker
  if [ "$fd" = 2 ]; then stream=stderr; fi
  dir="$(mktemp -d "$work/case.XXXXXX")"
  mkdir "$dir/temp"
  mkfifo "$dir/stdout.pipe" "$dir/stderr.pipe"
  slow_reader "$dir/stdout.pipe" "$dir/stdout.received" "$dir/go" &
  out_reader=$!
  slow_reader "$dir/stderr.pipe" "$dir/stderr.received" "$dir/go" &
  err_reader=$!
  (step "$dir" "$fd" "$prelude" "$start") > "$dir/stdout.pipe" 2> "$dir/stderr.pipe" || true
  touch "$dir/go"
  if [ -s "$dir/ready" ]; then kill "$(cat "$dir/ready")" 2> /dev/null || true; fi
  wait "$out_reader" "$err_reader"
  checked=$((checked + 1))
  received="$dir/$stream.received"
  if [ -e "$dir/problem" ] || [ ! -e "$dir/writer.status" ]; then
    fail "$place: $start
  could not be checked on the step's $stream: $(cat "$dir/problem" 2> /dev/null || echo "the start line failed")
  stderr: $(tr -d '\0' < "$dir/stderr.received")"
    return
  fi
  gate="$(cat "$dir/gate")"
  status="$(cat "$dir/writer.status")"
  if [ "$gate" = exited ] && [ "$status" != 0 ]; then
    fail "$place: $start
  shares the step's $stream: while the started process ran, a $payload_size-byte write to the step's $stream
  failed with its reader still open (exit $status): $(cat "$dir/writer.err")"
  elif [ "$gate" = exited ]; then
    fail "$place: the $payload_size-byte write to the step's $stream never filled the pipe, so nothing was proven."
  elif [ "$gate" != blocked ]; then
    fail "$place: the write to the step's $stream $gate."
  elif [ "$status" != 0 ] || ! cmp -s "$work/payload" "$received"; then
    fail "$place: the write to the step's $stream blocked, then lost bytes once the reader drained (exit $status,
  $(wc -c < "$received") of $payload_size bytes arrived): $(cat "$dir/writer.err")"
  fi
  for marker in "started process stdout marker" "started process stderr marker"; do
    if grep -qaF "$marker" "$dir/stdout.received" "$dir/stderr.received"; then
      fail "$place: $start
  wrote \"$marker\" to the step's output instead of a file under \$RUNNER_TEMP."
    elif ! grep -rqF "$marker" "$dir/temp"; then
      fail "$place: $start
  left no \"$marker\" in a file under \$RUNNER_TEMP."
    fi
  done
}

for file in .github/workflows/*.yml .github/actions/*/action.yml; do
  collect "$file"
done
for file in "${sources[@]}"; do
  collect "$file"
done
for i in "${!starts[@]}"; do
  check_stream "${places[$i]}" "${preludes[$i]}" "${starts[$i]}" 1
  check_stream "${places[$i]}" "${preludes[$i]}" "${starts[$i]}" 2
done

check_stop() {
  local name="$1" commands="$2" expected_status="$3" expect_log="$4" dir status=0 server marker
  dir="$(mktemp -d "$work/stop.XXXXXX")"
  mkdir "$dir/temp"
  env PATH="$work/bin:$PATH" RUNNER_TEMP="$dir/temp" SERVER_READY="$dir/ready" BASE_URL="file://$dir/ready" \
    timeout 60 bash --noprofile --norc -eo pipefail -c "source scripts/lib/test-server.sh
start_test_server
$commands" > "$dir/stdout" 2> "$dir/stderr" || status=$?
  checked=$((checked + 1))
  if [ ! -s "$dir/ready" ]; then
    fail "When $name, the test server never started: $(cat "$dir/stderr")"
    return
  fi
  server="$(cat "$dir/ready")"
  echo "$server" >> "$work/servers"
  if [ "$status" != "$expected_status" ]; then
    fail "When $name, the step exited $status instead of $expected_status. stderr: $(cat "$dir/stderr")"
  fi
  if [ -e "/proc/$server" ]; then
    fail "When $name, the test server was still running or unreaped after the step ended."
  fi
  if [ "$expect_log" = yes ]; then
    for marker in "started process stdout marker" "started process stderr marker"; do
      if ! grep -qF "$marker" "$dir/stdout"; then
        fail "When $name, the step's output lacks the server's \"$marker\"."
      fi
    done
  elif [ -s "$dir/stdout" ] || [ -s "$dir/stderr" ]; then
    fail "When $name, the step printed: $(cat "$dir/stdout" "$dir/stderr")"
  fi
}

check_stop "a later command fails" "bash -c 'exit 42'" 42 yes
check_stop "a later command fails after the server log is gone" 'rm -f -- "$RUNNER_TEMP"/*
bash -c "exit 42"' 42 no
check_stop "every later command passes" "true" 0 no

if [ "$wrong" != 0 ]; then
  echo "Background starts sharing the step's output, or a bad test server stop: $wrong problems in $checked checks." >&2
  exit 1
fi
if [ "${#starts[@]}" != "$expected_starts" ]; then
  echo "Background starts found: ${#starts[@]}, not the $expected_starts this script counts on." >&2
  exit 1
fi
echo "No background start shares the step's output, and the test server stops cleanly: all $checked checks."
