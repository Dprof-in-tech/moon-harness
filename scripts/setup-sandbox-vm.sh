#!/bin/bash
# Manual provisioning for a sandbox VM (e.g. when baking a custom image).
# Moon's VMManager runs an equivalent startup script automatically; this is
# only needed if you want to pre-install tooling or pre-clone repos.
#
# Usage: sudo SANDBOX_USER=moon ./setup-sandbox-vm.sh
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

SANDBOX_USER="${SANDBOX_USER:-moon}"
NODE_MAJOR="${SANDBOX_NODE_MAJOR:-22}"
GO_VERSION="${SANDBOX_GO_VERSION:-}"

echo "Setting up sandbox VM for user ${SANDBOX_USER}..."

apt-get update
apt-get install -y \
  ca-certificates \
  curl \
  gnupg \
  git \
  wget \
  build-essential \
  python3 \
  python3-pip \
  docker.io

# Node.js from NodeSource (Ubuntu's nodejs is far too old)
curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
apt-get install -y nodejs

# Go from go.dev (Ubuntu's golang-go is far too old); latest stable unless pinned
if [ -z "${GO_VERSION}" ]; then
  GO_VERSION="$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -n1)"
fi
curl -fsSL "https://go.dev/dl/${GO_VERSION}.linux-amd64.tar.gz" -o /tmp/go.tgz
rm -rf /usr/local/go
tar -C /usr/local -xzf /tmp/go.tgz
rm -f /tmp/go.tgz
ln -sf /usr/local/go/bin/go /usr/local/bin/go
ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt

# Docker Compose v2 plugin (+ legacy docker-compose shim)
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL https://github.com/docker/compose/releases/latest/download/docker-compose-linux-x86_64 \
  -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
ln -sf /usr/local/lib/docker/cli-plugins/docker-compose /usr/local/bin/docker-compose

systemctl enable docker
systemctl start docker

# Login user (normally created by the GCP guest agent from ssh-keys metadata)
id -u "${SANDBOX_USER}" >/dev/null 2>&1 || useradd -m -s /bin/bash "${SANDBOX_USER}"
usermod -aG docker "${SANDBOX_USER}"

# Workspace
mkdir -p /workspace/sessions
chown -R "${SANDBOX_USER}:${SANDBOX_USER}" /workspace

# Private repos are seeded per-session via sandbox_seed_repo on the Moon
# host (SFTP bundle → VM git clone). Do not bake unauthenticated clones here.

# Global dev tooling
npm install -g hardhat ganache

# Local safety net: remove session workspaces older than 24h.
# (Moon's own cleanup job deletes whole VMs; this only matters on long-lived images.)
cat > /usr/local/bin/sandbox-cleanup.sh << 'EOF'
#!/bin/bash
find /workspace/sessions -mindepth 1 -maxdepth 1 -type d -mmin +1440 -exec rm -rf {} +
EOF
chmod +x /usr/local/bin/sandbox-cleanup.sh

cat > /etc/cron.d/sandbox-cleanup << 'EOF'
0 * * * * root /usr/local/bin/sandbox-cleanup.sh
EOF

echo "Sandbox VM setup complete"
