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

FROM mcr.microsoft.com/devcontainers/base:ubuntu-24.04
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
COPY --from=builder /build/output/dist/otelcol-mongo /usr/local/bin/otelcol-mongo
ENV PATH=/opt/tablet-dev/bin:$PATH
USER vscode
