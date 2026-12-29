#!/usr/bin/env bash
# Puts what docker/Dockerfile copies into a folder, from a release's files, each checked against its .sha256.
#
#   docker-context.sh <tag> <folder>
set -euo pipefail

version=${1#v}
out=$2
files=$(mktemp -d)
trap 'rm -rf "$files"' EXIT
gh release download "$1" --dir "$files" --pattern "duolo-$version-linux-*.tar.gz*" --pattern "duolo-web-$version.tar.gz*"
(cd "$files" && sha256sum --check ./*.sha256)
mkdir -p "$out/amd64" "$out/arm64" "$out/web"
tar -xzf "$files/duolo-$version-linux-x86_64.tar.gz" -C "$out/amd64"
tar -xzf "$files/duolo-$version-linux-aarch64.tar.gz" -C "$out/arm64"
tar -xzf "$files/duolo-web-$version.tar.gz" -C "$out/web"
