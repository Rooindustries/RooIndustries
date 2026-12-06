#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$(realpath "$0")")/.."
expected_starts=2
payload_size=1048576
work="$(mktemp -d)"
touch "$work/started"
cleanup() {
  local pid args
  while read -r pid; do
    if mapfile -d '' args 2> /dev/null < "/proc/$pid/cmdline" && [[ "${args[*]}" == *"$work/"* ]]; then
      kill "$pid" 2> /dev/null || true
    fi
  done < "$work/started"
  rm -rf -- "${work:?}"
}
trap cleanup EXIT
wrong=0
checked=0
markers=("started process stdout marker" "started process stderr marker")

cat > "$work/server.mjs" << 'EOF'
import fs from "node:fs";
fs.writeFileSync(process.env.SERVER_PID, String(process.pid));
process.on("SIGTERM", () => {
  try {
    fs.writeSync(1, "started process stopped marker\n");
  } finally {
    process.exit(0);
  }
});
process.stdout.write("started process stdout marker\n", () => {
  process.stderr.write("started process stderr marker\n", () => {
    if (process.env.SERVER_DIES) process.exit(3);
    fs.writeFileSync(process.env.SERVER_READY, "");
  });
});
setTimeout(() => {}, 300_000);
EOF
node_path="$(command -v node)"
head -c "$payload_size" /dev/zero > "$work/payload"

fail() {
  wrong=$((wrong + 1))
  printf '%s\n' "$1" >&2
}

swap_in_stand_in() {
  printf '#!/usr/bin/env bash\nexec %q %q\n' "$node_path" "$work/server.mjs" > "$1"
  chmod +x "$1"
}

starts=()
preludes=()
places=()
sources=()

statement() {
  local text="$1" place="$2"
  text="${text#"${text%%[![:space:]]*}"}"
  text="${text%"${text##*[![:space:]]}"}"
  while [[ "$text" =~ ^(then|do|else|\{|\(|!)[[:space:]]+(.*)$ ]]; do text="${BASH_REMATCH[2]}"; done
  if [ "$3" = background ]; then
    starts+=("$text")
    preludes+=("$prelude")
    places+=("$place")
  elif [[ "$text" =~ ^(source|\.)[[:space:]]+(scripts/[^[:space:]]+)$ ]]; then
    if [ ! -f "${BASH_REMATCH[2]}" ]; then
      fail "$place sources ${BASH_REMATCH[2]}, which is not in the repository."
    elif [[ " ${sources[*]} " != *" ${BASH_REMATCH[2]} "* ]]; then
      sources+=("${BASH_REMATCH[2]}")
    fi
  elif [[ "$text" =~ ^[A-Za-z_][A-Za-z0-9_]*\+?=[^[:space:]]*$ ]] && [[ "$text" != *'$('* && "$text" != *'`'* ]]; then
    prelude+="$text"$'\n'
  fi
}

scan() {
  local LC_ALL=C
  local code="$1" place="$2" normalized i=0 n c quote="" text="" prelude="" line word parens=0
  local -a heredocs=() outer=()
  if ! normalized="$(eval "run_block() {"$'\n'"$code"$'\n'"}" 2>&1 && declare -f run_block)"; then
    fail "$place could not be parsed as bash: $normalized"
    return
  fi
  n="${#normalized}"
  while [ "$i" -lt "$n" ]; do
    c="${normalized:i:1}"
    if [ "$quote" = '"' ] && [ "${normalized:i:2}" = '$(' ]; then
      text+='$('
      outer+=("$quote:$parens")
      quote="" parens=0
      i=$((i + 1))
    elif [ -n "$quote" ]; then
      text+="$c"
      if [ "$c" = '\' ] && [ "$quote" = '"' ]; then
        text+="${normalized:i+1:1}"
        i=$((i + 1))
      elif [ "$c" = "$quote" ]; then
        quote=""
      fi
    else
      case "$c" in
        '(')
          parens=$((parens + 1))
          text+="$c"
          ;;
        ')')
          text+="$c"
          if [ "$parens" -gt 0 ]; then
            parens=$((parens - 1))
          elif [ "${#outer[@]}" -gt 0 ]; then
            quote="${outer[-1]%%:*}" parens="${outer[-1]#*:}"
            unset 'outer[-1]'
          fi
          ;;
        "'" | '"')
          quote="$c"
          text+="$c"
          ;;
        '\')
          text+="$c${normalized:i+1:1}"
          i=$((i + 1))
          ;;
        '&')
          if [[ "$i" -gt 0 && "${normalized:i-1:1}" == [\>\<\&\|] ]] || [[ "${normalized:i+1:1}" == [\&\>] ]]; then
            text+="$c"
          else
            statement "$text" "$place" background
            text=""
          fi
          ;;
        '<')
          if [ "${normalized:i:3}" != '<<<' ] && [ "${normalized:i:2}" = '<<' ] &&
             [[ "${normalized:i+2:64}" =~ ^-?[[:space:]]*[\'\"]?([A-Za-z_][A-Za-z0-9_]*) ]]; then
            heredocs+=("${BASH_REMATCH[1]}")
          fi
          text+="$c"
          ;;
        ';' | $'\n')
          statement "$text" "$place" statement
          text=""
          if [ "$c" = $'\n' ]; then
            for word in "${heredocs[@]}"; do
              while [ "$i" -lt "$n" ]; do
                line="${normalized:i+1}"
                line="${line%%$'\n'*}"
                i=$((i + ${#line} + 1))
                if [ "${line#"${line%%[!$'\t']*}"}" = "$word" ]; then break; fi
              done
            done
            heredocs=()
          fi
          ;;
        *) text+="$c" ;;
      esac
    fi
    i=$((i + 1))
  done
  statement "$text" "$place" statement
}

scan_workflow() {
  local file="$1" line indent number=0 column=-1 block="" block_line=0 block_indent=""
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    if [ "$column" -ge 0 ]; then
      indent="${line%%[![:space:]]*}"
      if [ -z "${line//[[:space:]]/}" ]; then
        block+=$'\n'
        continue
      elif [ "${#indent}" -gt "$column" ]; then
        block_indent="${block_indent:-${#indent}}"
        block+="${line:block_indent}"$'\n'
        continue
      fi
      scan "$block" "$file:$block_line"
      column=-1 block="" block_indent=""
    fi
    if [[ "$line" =~ ^([[:space:]]*-?[[:space:]]*)run:[[:space:]]*[\|\>][-+]?[[:space:]]*$ ]]; then
      column="${#BASH_REMATCH[1]}"
      block_line="$number"
    elif [[ "$line" =~ ^[[:space:]]*-?[[:space:]]*run:[[:space:]]+(.+)$ ]]; then
      scan "${BASH_REMATCH[1]}" "$file:$number"
    fi
  done < "$file"
  if [ "$column" -ge 0 ]; then scan "$block" "$file:$block_line"; fi
}

blocked() {
  local comm stat key value wchar=0
  read -r comm < "/proc/$1/comm" || return 1
  read -r stat < "/proc/$1/stat" || return 1
  while read -r key value; do
    if [ "$key" = wchar: ]; then wchar="$value"; fi
  done < "/proc/$1/io" || return 1
  stat="${stat##*) }"
  if [ "$comm" != head ] || [ "${stat%% *}" != S ] || [ "$wchar" = 0 ]; then
    last_wchar=""
    return 1
  fi
  [ "$wchar" = "$last_wchar" ] || { last_wchar="$wchar"; return 1; }
}

slow_reader() {
  exec < "$1"
  until [ -e "$3" ]; do sleep 0.01; done
  cat > "$2"
}

step() {
  local dir="$1" fd="$2" prelude="$3" start="$4" server writer status=0 tries=0 last_wchar="" word
  local -a words
  cd "$dir"
  export RUNNER_TEMP="$dir/temp" SERVER_READY="$dir/ready" SERVER_PID="$dir/pid"
  read -r -a words <<< "$start"
  for word in "${words[@]}"; do
    [[ "$word" =~ ^[A-Za-z_][A-Za-z0-9_]*= || "$word" == exec ]] || break
  done
  if [[ "$word" == */* ]]; then
    echo "the start names its program by path ($word), so it cannot be swapped for the stand-in" > "$dir/problem"
    return 0
  fi
  mkdir "$dir/bin"
  swap_in_stand_in "$dir/bin/$word"
  eval "$prelude"
  PATH="$dir/bin:$PATH" eval "$start &"
  server=$!
  echo "$server" >> "$work/started"
  until [ -e "$SERVER_READY" ]; do
    tries=$((tries + 1))
    if ! kill -0 "$server" 2> /dev/null || [ "$tries" -gt 600 ]; then
      echo "the stand-in for $word never got ready" > "$dir/problem"
      return 0
    fi
    sleep 0.05
  done
  head -c "$payload_size" /dev/zero 3>&"$fd" >&3 2> "$dir/writer.err" 3>&- &
  writer=$!
  echo exited > "$dir/gate"
  tries=0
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
  if [ -s "$dir/pid" ]; then kill "$(cat "$dir/pid")" 2> /dev/null || true; fi
  wait "$out_reader" "$err_reader"
  checked=$((checked + 1))
  received="$dir/$stream.received"
  if [ -e "$dir/problem" ] || [ ! -e "$dir/writer.status" ]; then
    fail "$place: $start
  could not be checked on the step's $stream: $(cat "$dir/problem" 2> /dev/null || echo "the start failed")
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
  for marker in "${markers[@]}"; do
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
  scan_workflow "$file"
done
for file in "${sources[@]}"; do
  scan "$(cat "$file")" "$file"
done
for i in "${!starts[@]}"; do
  check_stream "${places[$i]}" "${preludes[$i]}" "${starts[$i]}" 1
  check_stream "${places[$i]}" "${preludes[$i]}" "${starts[$i]}" 2
done

mkdir "$work/bin"
swap_in_stand_in "$work/bin/node"
check_stop() {
  local name="$1" how="$2" commands="$3" expected_status="$4" expect_log="$5" dies="${6-}" dir status=0 server
  local reader tries=0 marker script
  local -a step_env expected
  dir="$(mktemp -d "$work/stop.XXXXXX")"
  mkdir "$dir/temp"
  step_env=(PATH="$work/bin:$PATH" RUNNER_TEMP="$dir/temp" SERVER_READY="$dir/ready" SERVER_PID="$dir/pid"
    BASE_URL="file://$dir/ready" SERVER_DIES="$dies" FOREGROUND="$dir/foreground" REAL_NODE="$node_path")
  script="source scripts/lib/test-server.sh
start_test_server
$commands"
  if [ "$how" = terminated ]; then
    env "${step_env[@]}" bash --noprofile --norc -eo pipefail -c "$script" > "$dir/stdout" 2> "$dir/stderr" &
    server=$!
    until [ -s "$dir/foreground" ] || ! kill -0 "$server" 2> /dev/null; do sleep 0.05; done
    if [ -s "$dir/foreground" ]; then cat "$dir/foreground" >> "$work/started"; fi
    kill -TERM "$server" 2> /dev/null || true
    while kill -0 "$server" 2> /dev/null && [ "$tries" -lt 600 ]; do
      tries=$((tries + 1))
      sleep 0.1
    done
    kill -KILL "$server" 2> /dev/null || true
    wait "$server" || status=$?
  elif [ "$how" = full-pipe ]; then
    mkfifo "$dir/stdout.pipe"
    slow_reader "$dir/stdout.pipe" "$dir/stdout" "$dir/go" &
    reader=$!
    env "${step_env[@]}" timeout 60 bash --noprofile --norc -eo pipefail -c "$script" \
      > "$dir/stdout.pipe" 2> "$dir/stderr" || status=$?
    touch "$dir/go"
    wait "$reader"
  else
    env "${step_env[@]}" timeout 60 bash --noprofile --norc -eo pipefail -c "$script" \
      > "$dir/stdout" 2> "$dir/stderr" || status=$?
  fi
  checked=$((checked + 1))
  if [ ! -s "$dir/pid" ]; then
    fail "When $name, the test server never started: $(cat "$dir/stderr")"
    return
  fi
  server="$(cat "$dir/pid")"
  echo "$server" >> "$work/started"
  if [ "$status" != "$expected_status" ]; then
    fail "When $name, the step exited $status instead of $expected_status. stderr: $(cat "$dir/stderr")"
  fi
  if [ -e "/proc/$server" ]; then
    fail "When $name, the test server was still running or unreaped after the step ended."
  fi
  if [ "$expect_log" = yes ]; then
    expected=("${markers[@]}")
    if [ -z "$dies" ]; then expected+=("started process stopped marker"); fi
    for marker in "${expected[@]}"; do
      if ! grep -qF "$marker" "$dir/stdout"; then
        fail "When $name, the step's output lacks the server's \"$marker\", printed after the server stopped."
      fi
    done
  elif [ "$expect_log" = no ] && { [ -s "$dir/stdout" ] || [ -s "$dir/stderr" ]; }; then
    fail "When $name, the step printed: $(cat "$dir/stdout" "$dir/stderr")"
  fi
}

check_stop "a later command fails" exited "bash -c 'exit 42'" 42 yes
check_stop "a later command fails after the server log is gone" exited 'rm -f -- "$RUNNER_TEMP"/*
bash -c "exit 42"' 42 no
check_stop "a killed command leaves the step's stdout full and non-blocking" full-pipe \
  '"$REAL_NODE" -e "process.stdout.write(\"x\".repeat(1 << 20));
setTimeout(() => process.kill(process.pid, \"SIGKILL\"), 500)"' \
  137 unchecked
check_stop "the server exits before it is ready" exited "true" 1 yes dies
check_stop "the step is terminated" terminated \
  'bash -c '\''echo $$ > "$FOREGROUND"; exec -a "$FOREGROUND" sleep 60'\''' 143 yes
check_stop "every later command passes" exited "stop_test_server" 0 no

if [ "$wrong" != 0 ]; then
  echo "Background starts sharing the step's output, or a bad test server stop: $wrong problems in $checked checks." >&2
  exit 1
fi
if [ "${#starts[@]}" != "$expected_starts" ]; then
  echo "Background starts found: ${#starts[@]}, not the $expected_starts this script counts on." >&2
  exit 1
fi
echo "No background start shares the step's output, and the test server stops cleanly: all $checked checks."
