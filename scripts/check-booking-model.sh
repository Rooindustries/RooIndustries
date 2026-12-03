#!/usr/bin/env bash
set -euo pipefail

version=1.7.4
checksum=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
cache_dir="${TLA_TOOLS_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/tla-tools}"
mkdir -p "$cache_dir"
cache_dir="$(cd "$cache_dir" && pwd)"
jar="$cache_dir/tla2tools-$version.jar"
download=""
states="$(mktemp -d)"
liveness="$states/BookingHoldsLiveness.out"

cleanup() {
  set +e
  if [ -s "$liveness" ]; then
    cat "$liveness"
  fi
  local pid
  for pid in $(jobs -p); do
    kill "$pid" 2>/dev/null
  done
  wait
  rm -rf -- "$states" ${download:+"$download"}
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

has_checksum() {
  if command -v sha256sum >/dev/null; then
    printf '%s  %s\n' "$checksum" "$1" | sha256sum --check --status -
  else
    printf '%s  %s\n' "$checksum" "$1" | shasum -a 256 --check --status -
  fi
}

if ! has_checksum "$jar" 2>/dev/null; then
  download="$(mktemp "$cache_dir/tla2tools.XXXXXX")"
  curl --fail --silent --show-error --location \
    "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar" -o "$download"
  has_checksum "$download"
  mv "$download" "$jar"
  download=""
fi

start_tlc() {
  local name="$1"
  shift
  mkdir "$states/$name"
  java -XX:+UseParallelGC -Djava.io.tmpdir="$states/$name" -jar "$jar" -deadlock -workers auto -lncheck final \
    -metadir "$states/$name/meta" "$@" BookingHolds.tla &
}

cd "$(dirname "$0")/../formal"
start_tlc BookingHoldsLiveness -config BookingHoldsLiveness.cfg > "$liveness" 2>&1
live=$!

for config in BookingHolds BookingHoldsMove BookingHoldsRetries; do
  start_tlc "$config" -config "$config.cfg"
  wait "$!"
done

witnesses=(
  NotWitnessRetainedRetrySuccess
  NotWitnessThreeFailuresThenRelease
  NotWitnessReadThenCommitExpiryRace
  NotWitnessVisitorClaimsExpiredRetained
  NotWitnessLateCaptureAfterFailure
  NotWitnessClaimCrashReconcileReschedule
  NotWitnessPendingVetoFailureReschedule
  NotWitnessNonceBoundaryFallbackRelease
)
for inv in "${witnesses[@]}"; do
  cfg="$states/witness-$inv.cfg"
  cat > "$cfg" <<EOF
SPECIFICATION RetrySpec
CONSTANTS
  Tabs = {t1, t2}
  Slots = {s1}
  HoldMinutes = 1
  Backstop = 1
  MaxTime = 1
  MaxNonce = 6
  MaxRetries = 3
SYMMETRY TabPermutations
INVARIANT $inv
EOF
  out="$states/witness-$inv.out"
  start_tlc "witness-$inv" -config "$cfg" > "$out" 2>&1
  if wait "$!"; then
    echo "Reachability witness failed (never violated): $inv" >&2
    cat "$out" >&2
    exit 1
  fi
  if ! grep -Fq "Invariant $inv is violated." "$out"; then
    echo "Reachability witness errored unexpectedly: $inv" >&2
    cat "$out" >&2
    exit 1
  fi
  echo "Reachability witness verified: $inv"
  grep -E '^[0-9]+ states generated, |^The depth of the complete state graph search is |^Finished in ' "$out"
done

wait "$live"
