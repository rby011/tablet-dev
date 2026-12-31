#!/usr/bin/env bash
# Both first launch and resume. No VM privileges or externally bound service required.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../agent-lab"
data=/workspaces/.tablet-dev-data
if [[ ! -e "$data" && ! -w /workspaces ]]; then
    # A new workspace volume may only allow root to create top-level directories.
    sudo -n mkdir -m 700 "$data"
    sudo -n chown "$(id -u):$(id -g)" "$data"
fi
exec /opt/tablet-dev/bin/python -B ../.devcontainer/services.py "$data"
