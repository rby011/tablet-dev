# Go, OCB and build caches stay out of the development image.
FROM ubuntu:24.04 AS builder
RUN test "$(dpkg --print-architecture)" = amd64 && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git
WORKDIR /build
ENV PATH=/usr/local/go/bin:$PATH GOBIN=/usr/local/bin GOMAXPROCS=2 GOTOOLCHAIN=local
RUN curl -fsSL --retry 3 https://go.dev/dl/go1.27.5.linux-amd64.tar.gz -o go.tgz \
    && echo "174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91  go.tgz" | sha256sum -c - \
    && tar -C /usr/local -xzf go.tgz \
    && CGO_ENABLED=0 go install -trimpath go.opentelemetry.io/collector/cmd/builder@v0.167.0 \
    && mv /usr/local/bin/builder /usr/local/bin/ocb
COPY agent-lab/experiments/mongodb-exporter/build.sh agent-lab/experiments/mongodb-exporter/builder.yaml agent-lab/experiments/mongodb-exporter/collector.yaml ./
RUN bash build.sh /build/output

FROM mcr.microsoft.com/devcontainers/base:ubuntu-24.04 AS runtime
USER root
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       bubblewrap libseccomp2 python3.12-venv ca-certificates curl gnupg \
    && curl -fsSL --retry 3 https://pgp.mongodb.com/server-8.0.asc -o /tmp/mongodb.asc \
    && gpg --dearmor -o /usr/share/keyrings/mongodb-server-8.0.gpg /tmp/mongodb.asc \
    && echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse' > /etc/apt/sources.list.d/mongodb-org-8.0.list \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mongodb-org-server \
    && rm -rf /var/lib/apt/lists/* /tmp/mongodb.asc
COPY agent-lab/requirements.txt /tmp/agent.txt
COPY agent-lab/experiments/mongodb-exporter/requirements.txt /tmp/mongo.txt
RUN python3.12 -m venv /opt/tablet-dev \
    && /opt/tablet-dev/bin/python -m pip install --no-cache-dir --only-binary=:all: \
        -r /tmp/agent.txt -r /tmp/mongo.txt \
    && /opt/tablet-dev/bin/python -m pip check

# If the running container denies nested namespaces, the agent can show this
# measured assertion. No workspace mount or secret is present during this build.
FROM runtime AS observation
WORKDIR /observation
COPY agent-lab/agent_lab/__init__.py agent-lab/agent_lab/tools.py agent-lab/agent_lab/_sandbox.py agent-lab/agent_lab/_worker.py ./agent_lab/
COPY agent-lab/fixtures/review_wait/review.py agent-lab/fixtures/review_wait/test_review.py.in agent-lab/fixtures/review_wait/review_wait_time.json ./fixtures/review_wait/
USER vscode
RUN --network=none /usr/bin/env -i /opt/tablet-dev/bin/python -I -B - <<'PY'
import json
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, "/observation")
from agent_lab import tools

files = tools._snapshot()
with tempfile.TemporaryDirectory() as tmp:
    (Path(tmp) / "test_review.py").write_bytes(files["test_review.py.in"])
    (Path(tmp) / "review.py").write_bytes(files["review.py"])
    result = subprocess.run(
        [sys.executable, "-I", "-B", "/observation/agent_lab/_worker.py"],
        env={"PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"}, cwd=tmp,
        check=True, stdout=subprocess.PIPE, timeout=10,
    )
comparison = json.loads(result.stdout)
if comparison != [3, 30, 24] or any(type(n) is not int for n in comparison):
    raise SystemExit("unexpected review-wait-v1 observation")
Path("/tmp/test-receipt.json").write_text(json.dumps({
    "digests": tools.DIGESTS, "comparison": comparison
}))
PY

FROM runtime
COPY --from=observation /tmp/test-receipt.json /opt/tablet-dev/test-receipt.json
COPY --from=builder /build/output/dist/otelcol-mongo /usr/local/bin/otelcol-mongo
ENV PATH=/opt/tablet-dev/bin:$PATH
USER vscode
