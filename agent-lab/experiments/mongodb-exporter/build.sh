#!/usr/bin/env bash
# Build in a fresh, user-selected directory outside the checkout.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=${1:?usage: bash build.sh NEW_OUTPUT_DIRECTORY}
mkdir -- "$out"
cd "$out"
rev=cd49e94cdffd7fec5bcff7e7c35a099cc3f03639
git init --quiet upstream
git -C upstream fetch --quiet --depth=1 https://github.com/infosys-otel/otel-collector-mongodbexporter.git "$rev"
git -C upstream checkout --quiet --detach FETCH_HEAD
test "$(git -C upstream rev-parse HEAD)" = "$rev"
test -z "$(git -C upstream status --porcelain)"
cp "$here/builder.yaml" .
export CGO_ENABLED=0 GOFLAGS=-buildvcs=false
ocb version 2>&1 | grep -F 'v0.167.0'
ocb --config=builder.yaml
(cd dist && go mod verify)
dist/otelcol-mongo validate --config="file:$here/collector.yaml"
dist/otelcol-mongo components > components.yaml
grep -F 'name: mongodb' components.yaml
go version -m dist/otelcol-mongo > modules.txt
sha256sum dist/otelcol-mongo > SHA256SUMS
cat SHA256SUMS
