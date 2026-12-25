#!/usr/bin/env bash
# Install CI's JDK by copying it out of the official Temurin Docker image.
#
#   scripts/ci-install-jdk.sh <destination>
#
# Under GitHub Actions it also exports JAVA_HOME and puts the JDK's bin on PATH
# for the steps that follow. The destination must not exist yet.
#
# Why not actions/setup-java: it finds Temurin through api.adoptium.net, which
# was taken offline over a security incident on 2026-12-24, and every harness
# job failed with it. The digest below names one exact image, so neither an
# outage of that API nor a tag pushed again later can change what CI runs. The
# digest predates the incident: a local pull had it on 2026-11-28.
#
# Keep the build the same as DEFAULT_REFERENCE_IMAGE in
# packages/rhino-local/src/jvm.ts (that one is the JRE; this needs javac). The
# harness tests fail in CI when the two versions differ, but would not notice
# another vendor's build of the same version. To move to a new build, change
# together: both digests, EXPECTED_BUILD here, and the vendor version that
# packages/rhino-local/test/runner.test.ts expects in CI.
set -euo pipefail

IMAGE="eclipse-temurin:25.0.4_7-jdk@sha256:97014c4b396021f9ddb7d592a7dbedb0c4e4215c29e03dc01c393558aefb71c2"
EXPECTED_BUILD="Temurin-25.0.4+7"

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: scripts/ci-install-jdk.sh <destination>" >&2
  exit 2
fi
dest="$1"
case "$dest" in
  /*) ;;
  *) dest="$PWD/$dest" ;;
esac
# `docker cp` into a directory that exists nests the copy inside it.
if [ -e "$dest" ] || [ -L "$dest" ]; then
  echo "ci-install-jdk: $dest already exists" >&2
  exit 1
fi

docker pull --quiet "$IMAGE"
container="$(docker create "$IMAGE")"
trap 'docker rm "$container" >/dev/null' EXIT
mkdir -p "$(dirname "$dest")"
docker cp --quiet "$container:/opt/java/openjdk" "$dest"

if ! grep -qxF "IMPLEMENTOR_VERSION=\"$EXPECTED_BUILD\"" "$dest/release"; then
  echo "ci-install-jdk: the image does not hold $EXPECTED_BUILD:" >&2
  cat "$dest/release" >&2
  exit 1
fi

if [ -n "${GITHUB_ENV:-}" ] && [ -n "${GITHUB_PATH:-}" ]; then
  # The copy has to run on this machine, not only in the image it came from.
  "$dest/bin/java" -version
  "$dest/bin/javac" -version
  echo "JAVA_HOME=$dest" >>"$GITHUB_ENV"
  echo "$dest/bin" >>"$GITHUB_PATH"
fi
echo "installed $EXPECTED_BUILD in $dest"
