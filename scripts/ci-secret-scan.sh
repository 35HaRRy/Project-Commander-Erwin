#!/usr/bin/env bash
# Run the pinned scanner against the committed tree and current event's introduced history.
# Do not read runner credentials, workspace secrets or report values.
set -euo pipefail
scanner=${1:?pass the checksum-verified gitleaks executable}
base=${2:-}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/snapshot" "$work/negative"
printf '[extend]\nuseDefault = true\n' > "$work/config.toml"
# Exercise the actual scanner with a fresh synthetic credential-shaped value,
# never a real secret. No literal credential is checked in or printed.
printf 'api_key = "%s"\n' "$(openssl rand -hex 24)" > "$work/negative/fixture.txt"
status=0
"$scanner" dir --config "$work/config.toml" --redact=100 --no-banner --exit-code 42 "$work/negative" >/dev/null 2>&1 || status=$?
if [[ $status != 42 ]]; then
  echo 'secret scanner negative-control did not reject the synthetic fixture' >&2
  exit 1
fi
echo 'secret scanner negative-control rejected the synthetic fixture'
git archive HEAD | tar -xf - -C "$work/snapshot"
"$scanner" dir --config "$work/config.toml" --redact=100 --no-banner "$work/snapshot"
if [[ -n "$base" && "$base" != 0000000000000000000000000000000000000000 ]]; then
  [[ "$base" =~ ^[0-9a-f]{40}$ ]]
  git cat-file -e "$base^{commit}"
  "$scanner" git --config "$work/config.toml" --redact=100 --no-banner --log-opts="${base}..HEAD" .
fi
