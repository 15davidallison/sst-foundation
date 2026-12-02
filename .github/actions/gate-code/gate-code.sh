#!/usr/bin/env bash
# See action.yml. The code must never reach the log: it is masked before anything else happens, it is never on a
# command line (jq reads it from the environment, the AWS CLI from stdin), and errors print AWS's message only.
set -euo pipefail
: "${APP:?}" "${STAGE:?}" "${GITHUB_ENV:?}"
PRODUCTION_STAGE=${PRODUCTION_STAGE:-production}
param="/qa/$APP/nonprod-gate-token"
tmp=${RUNNER_TEMP:-/tmp}

if [ "$STAGE" = production ] || [ "$STAGE" = "$PRODUCTION_STAGE" ]; then
  if [ "${ROTATE:-false}" = true ]; then echo "::error::$STAGE isn't gated; rotate the gate code on staging"; exit 1; fi
  echo "$STAGE isn't gated; no gate code needed"
  exit 0
fi

if [ "${ROTATE:-false}" = true ]; then
  [ "$STAGE" = staging ] || { echo "::error::Rotate the gate code on staging (got $STAGE); previews follow it"; exit 1; }
  NEW_CODE=$(openssl rand -hex 32)
  echo "::add-mask::$NEW_CODE"
  export NEW_CODE PARAM="$param" DESCRIPTION="$APP non-prod CloudFront gate code (sst-foundation gate-code; rotate with ops)"
  # The request goes through a private temp file, removed right after: the AWS CLI reads nothing from
  # `file:///dev/stdin` on the runner ("Invalid JSON received", v0.10.0's first rotation), and a value on the command
  # line would be visible to other processes.
  req=$(umask 077 && mktemp "$tmp/gate-put.XXXXXX")
  trap 'rm -f "$req"' EXIT
  jq -n '{Name: env.PARAM, Value: env.NEW_CODE, Type: "SecureString", Overwrite: true, Description: env.DESCRIPTION}' > "$req"
  unset NEW_CODE
  version=$(aws ssm put-parameter --cli-input-json "file://$req" --query Version --output text)
  rm -f "$req"
  aws ssm add-tags-to-resource --resource-type Parameter --resource-id "$param" \
    --tags "Key=app,Value=$APP" Key=env,Value=nonprod Key=managed-by,Value=sst-foundation
  echo "Wrote a new gate code to $param (version $version)"
  { echo "### Gate code rotated"; echo; echo "\`$param\` is now version $version. The old code stops working as each stage redeploys."; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
fi

if ! code=$(aws ssm get-parameter --name "$param" --with-decryption --query Parameter.Value --output text 2> "$tmp/gate-code.err"); then
  if grep -q ParameterNotFound "$tmp/gate-code.err"; then
    if [ "${ALLOW_MISSING:-false}" = true ]; then
      echo "No gate code at $param; exporting a hash nothing matches (removal only)"
      echo "NONPROD_GATE_TOKEN_SHA256=$(printf '0%.0s' {1..64})" >> "$GITHUB_ENV"
      exit 0
    fi
    echo "::error::No gate code for $APP at $param yet. Create it with the ops workflow: action rotate-gate-code, stage staging."
  else
    echo "::error::Couldn't read $param: $(tr '\n' ' ' < "$tmp/gate-code.err")"
  fi
  exit 1
fi
# Mask line by line: a single ::add-mask:: of a multi-line value would print its later lines in clear.
while IFS= read -r line; do [ -n "$line" ] && echo "::add-mask::$line"; done <<< "$code"
case "$code" in *$'\n'* | "") echo "::error::$param must hold a single-line code"; exit 1 ;; esac
hash=$(printf %s "$code" | sha256sum | cut -d' ' -f1)
{ echo "NONPROD_GATE_TOKEN=$code"; echo "NONPROD_GATE_TOKEN_SHA256=$hash"; } >> "$GITHUB_ENV"
echo "Gate code read from $param (masked); exported for this job's deploy and smoke steps"
