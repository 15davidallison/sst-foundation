#!/usr/bin/env bash
# See action.yml. The rule every path keeps: while a stage's gate is off, its sign-in uses real codes.
#   - gate-off turns real sign-in on first, waits for running functions to see it, and only then opens the gate.
#   - Real sign-in ends a minute after the gate closes, and can't be ended while a gate that shares the table is off.
# Previews use staging's doorman table, so every live stage's gate counts. The table's SETTINGS/signin item holds
# realSignInUntil (read by doorman) and gateOffUntil:<stage> (what this script opened), in epoch milliseconds.
set -euo pipefail
: "${ACTION:?}" "${APP:?}" "${STAGE:?}"
fail() { echo "::error::$1"; exit 1; }
[[ "$STAGE" =~ ^(staging|pr-[1-9][0-9]*)$ ]] || fail "Timed windows are for staging and previews (got $STAGE)"
case "$ACTION" in
  gate-off|real-sign-in) [[ "${MINUTES:-}" =~ ^(15|60|240)$ ]] || fail "$ACTION needs minutes: 15, 60 or 240" ;;
  gate-on|test-sign-in) ;;
  *) fail "Unknown action '$ACTION'" ;;
esac

TABLE="$APP-staging-doorman"
KEY='{"pk":{"S":"SETTINGS"},"sk":{"S":"signin"}}'
GRACE=60000      # real sign-in outlasts a gate by this
CLOSING=120000   # after gate-on, how long an edge location may still have the old value
SETTLE=${SETTLE_SECONDS:-15} # doorman reads the setting at most every 10 s
now() { date +%s%3N; }
max() { local m=$1 n; for n in "$@"; do if [ "$n" -gt "$m" ]; then m=$n; fi; done; echo "$m"; }

# This app's gate stores, one per live gated stage: <app>-<stage>-<Router>KvStore[-<suffix>].
stores=$(aws cloudfront list-key-value-stores --output json |
  jq -c --arg app "$APP" '[.KeyValueStoreList.Items[]? | . as $s | (.Name | select(startswith($app + "-")) | ltrimstr($app + "-") | capture("^(?<stage>staging|pr-[1-9][0-9]*)-.*KvStore")?) | {stage, arn: $s.ARN}]')
[ "$(jq --arg s "$STAGE" 'map(select(.stage == $s)) | length' <<< "$stores")" = 1 ] || fail "Expected one gate store for $APP $STAGE"
arn=$(jq -r --arg s "$STAGE" '.[] | select(.stage == $s) | .arn' <<< "$stores")

# Sets $real (realSignInUntil), $mine (this stage's gate) and $gates (the latest gate of any live stage).
read_windows() {
  local names proj item
  names=$(jq -c '[.[].stage] | unique | to_entries | map({key: "#g\(.key)", value: "gateOffUntil:\(.value)"}) | from_entries | . + {"#r": "realSignInUntil"}' <<< "$stores")
  proj=$(jq -r 'keys | join(", ")' <<< "$names")
  item=$(aws dynamodb get-item --table-name "$TABLE" --key "$KEY" --consistent-read --projection-expression "$proj" --expression-attribute-names "$names" --output json)
  [ -n "$item" ] || item='{}'
  real=$(jq -r '.Item.realSignInUntil.N // "0"' <<< "$item")
  mine=$(jq -r --arg k "gateOffUntil:$STAGE" '.Item[$k].N // "0"' <<< "$item")
  gates=$(jq -r '[.Item // {} | to_entries[] | select(.key | startswith("gateOffUntil:")) | .value.N | tonumber] | max // 0' <<< "$item")
}

# save <realSignInUntil> <this stage's gateOffUntil>: only if realSignInUntil is still what was read. 1 = it changed.
save() {
  local out
  if out=$(aws dynamodb update-item --table-name "$TABLE" --key "$KEY" \
    --update-expression 'SET #r = :r, #g = :g' --condition-expression 'attribute_not_exists(#r) OR #r = :seen' \
    --expression-attribute-names "{\"#r\":\"realSignInUntil\",\"#g\":\"gateOffUntil:$STAGE\"}" \
    --expression-attribute-values "{\":r\":{\"N\":\"$1\"},\":g\":{\"N\":\"$2\"},\":seen\":{\"N\":\"$real\"}}" 2>&1); then return 0; fi
  if grep -q ConditionalCheckFailed <<< "$out"; then return 1; fi
  fail "Couldn't write $TABLE: $(tr '\n' ' ' <<< "$out")"
}

put_gate() { # retried: a write needs the store's current ETag, which a concurrent write changes
  local etag i
  for i in 1 2 3; do
    etag=$(aws cloudfront-keyvaluestore describe-key-value-store --kvs-arn "$arn" --query ETag --output text)
    if aws cloudfront-keyvaluestore put-key --kvs-arn "$arn" --if-match "$etag" --key gate-off-until --value "$1" > /dev/null; then return 0; fi
    sleep "$i"
  done
  fail "Couldn't write gate-off-until for $APP $STAGE"
}

if [ "$ACTION" = gate-on ]; then put_gate 0; fi # before anything else: closing must not depend on the table

saved=
for _ in 1 2 3 4 5; do
  read_windows
  t=$(now)
  case "$ACTION" in
    # Always a new value (+1), so a test-sign-in that read the old one fails its condition.
    gate-off) end=$((t + MINUTES * 60000)); new_real=$(max $((real + 1)) $((end + GRACE))); new_gate=$end ;;
    gate-on) new_real=$real; new_gate=$mine; if [ "$mine" -gt $((t + CLOSING)) ]; then new_gate=$((t + CLOSING)); fi ;;
    real-sign-in)
      end=$((t + MINUTES * 60000)); new_gate=$mine
      if [ "$gates" -gt "$t" ]; then end=$(max "$end" $((gates + GRACE))); fi
      new_real=$end ;;
    test-sign-in)
      if [ $((gates + GRACE)) -gt "$t" ] && [ "$gates" -gt 0 ]; then
        fail "A gate is off, or closed moments ago, on a stage that shares this sign-in: turn it on and wait up to 3 minutes. Real sign-in stays on meanwhile."
      fi
      new_real=$t; new_gate=$mine ;;
  esac
  if save "$new_real" "$new_gate"; then saved=1; break; fi
done
[ -n "$saved" ] || fail "The sign-in setting kept changing; try again"

if [ "$ACTION" = gate-off ]; then
  sleep "$SETTLE"
  read_windows # a gate-on or another gate-off since then wins: opening now would outlast what the table says
  [ "$mine" = "$end" ] || fail "Another run changed $STAGE's gate meanwhile, so this one didn't open it. Real sign-in stays on."
  put_gate "$end"
fi

at() { date -u -d "@$(($1 / 1000))" '+%Y-%m-%d %H:%M UTC'; }
case "$ACTION" in
  gate-off) msg="The gate is off until $(at "$end"), with real sign-in codes." ;;
  gate-on) msg="The gate is on. Real sign-in ends at its own time, or with test-sign-in." ;;
  real-sign-in) msg="Real sign-in codes until $(at "$end"), on staging and its previews." ;;
  test-sign-in) msg="Sign-in is back on the test code." ;;
esac
echo "$msg"
{ echo "### $ACTION $STAGE"; echo; echo "$msg"; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
