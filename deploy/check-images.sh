#!/bin/sh
# Looks for known severe vulnerabilities in the images that run in production. Fails on those that
# have a fix. Needs the images that POS_IMAGE and POS_DB_IMAGE name.
set -eu
cd "$(dirname "$0")"
# 0.77.0, by its content, so nobody can put something else behind the name.
SCANNER=aquasec/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
tunnel=$(sed -n 's/^ *image: \(cloudflare.*\)/\1/p' production.yaml)
docker pull --quiet "$tunnel" >/dev/null
failed=
for image in "${POS_IMAGE:-pos-coa:local}" "${POS_DB_IMAGE:-pos-db:check}" "$tunnel"; do
  # As a file, so the scanner does not get control of Docker.
  docker save --output "$WORK/image.tar" "$image"
  echo "== $image"
  # As this user, who could not remove the files of another one afterwards.
  docker run --rm --user "$(id -u):$(id -g)" -v "$WORK:/work" "$SCANNER" image --quiet --cache-dir /work/cache --input /work/image.tar \
    --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 || failed=1
done
[ -z "$failed" ] || { echo 'Update these. Most often a newer base image or package is enough.' >&2; exit 1; }
echo 'No severe vulnerability with a fix is known.'
