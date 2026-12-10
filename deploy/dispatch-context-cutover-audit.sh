#!/usr/bin/env bash
# Run before and after the release. The results contain public aggregate counters only.
set -euo pipefail
origin=${KITANI_GATEWAY_PUBLIC_ORIGIN:-https://subnet.kitani.ai}
model=qwen/qwen3.8-27b-uncensored
leaderboard=$(curl -fsS --max-time 10 "$origin/v1/subnet/leaderboard")
printf '%s\n' "$leaderboard" | jq -c --arg model "$model" --args '
  .miners as $miners | $ARGS.positional[] as $prefix |
  [$miners[] | select(.hotkey | startswith($prefix))] as $matches |
  if ($matches | length) != 1 then {prefix:$prefix, matches:($matches|length)}
  else $matches[0] | {hotkey,uid,online,qualification:.dispatch_qualification[$model]} end
' "$@"
for prefix in "$@"; do
  hotkey=$(printf '%s\n' "$leaderboard" | jq -r --arg prefix "$prefix" '[.miners[] | select(.hotkey | startswith($prefix))] | if length==1 then .[0].hotkey else empty end')
  if [[ -n "$hotkey" ]]; then
    curl -fsS --max-time 10 "$origin/v1/subnet/leaderboard?view=capacity&hotkey=$hotkey" | jq -c '{hotkey,status,evidence}'
  fi
done
