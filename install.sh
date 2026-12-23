#!/usr/bin/env bash
# Installs SEJBOSEJBO.TV on Linux, with Docker when it is there and without it otherwise.
#   ./install.sh            choose by itself
#   ./install.sh --docker   use Docker
#   ./install.sh --native   without Docker
set -euo pipefail
cd "$(dirname "$0")"

MEDIAMTX=1.23.0
NODE_MAJOR=24
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
random() { head -c 256 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | head -c "$1" || true; }

mode="${1:-}"
case "$mode" in
  --docker | --native) ;;
  "") if docker compose version >/dev/null 2>&1; then mode=--docker; else mode=--native; fi ;;
  *) die "unknown option $mode (use --docker or --native)" ;;
esac

new_password=""
if [ ! -f .env ]; then
  new_password="$(random 16)"
  sed -e "s/^ADMIN_PASSWORD=.*/ADMIN_PASSWORD=$new_password/" -e "s/^SESSION_SECRET=.*/SESSION_SECRET=$(random 48)/" .env.example > .env
  chmod 600 .env
  say "Created .env with new random passwords"
fi

finish() {
  say "Done: http://localhost:$1"
  if [ -n "$new_password" ]; then echo "Log in as admin with password $new_password (also in .env)"; fi
  echo "Settings are in .env. The admin page shows whether the graphics card is used."
}

if [ "$mode" = --docker ]; then
  docker info >/dev/null 2>&1 || die "Docker does not answer. Start it, or run this with sudo."
  files=docker-compose.yml
  if command -v nvidia-smi >/dev/null && nvidia-smi -L >/dev/null 2>&1; then
    if docker info 2>/dev/null | grep -qi nvidia; then
      say "Found an NVIDIA card"
      files="$files:docker-compose.nvidia.yml"
    else
      say "There is an NVIDIA card, but Docker cannot use it yet. Install the NVIDIA Container Toolkit and run this again."
    fi
  elif [ -e /dev/dri/renderD128 ]; then
    say "Found an Intel or AMD graphics chip"
    files="$files:docker-compose.intel-amd.yml"
  else
    say "No graphics card found, the processor makes the video qualities"
  fi
  grep -v '^COMPOSE_FILE=' .env > .env.new || true
  echo "COMPOSE_FILE=$files" >> .env.new
  chmod 600 .env.new
  mv .env.new .env
  docker compose up -d
  port="$(sed -n 's/^HOST_PORT=//p' .env)"
  finish "${port:-3030}"
  exit
fi

# --- Without Docker -----------------------------------------------------------
case "$(uname -m)" in
  x86_64) arch=amd64 node_arch=x64 sum=cd82c51ba450f2a495a54e3a2780c63cfe06fc2686ef453171b71759f1c30bbc ;;
  aarch64) arch=arm64 node_arch=arm64 sum=012019f4a4b63f3b6a0fded157ec849b0731e16a650e074ce0111f6769dbb8ef ;;
  *) die "this processor type is not supported: $(uname -m)" ;;
esac

if command -v apt-get >/dev/null; then
  say "Installing FFmpeg"
  as_root apt-get update -qq
  as_root apt-get install -y -qq ffmpeg curl ca-certificates xz-utils
  # Graphics drivers are a bonus: not every system or processor has them
  as_root apt-get install -y -qq mesa-va-drivers || true
  as_root apt-get install -y -qq intel-media-va-driver-non-free || as_root apt-get install -y -qq intel-media-va-driver || true
fi
for tool in ffmpeg curl tar xz sha256sum; do
  command -v "$tool" >/dev/null || die "please install $tool with your package manager and run this again"
done

node_ok() { "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 9) ? 0 : 1)' 2>/dev/null; }
if [ -x runtime/bin/node ] && node_ok runtime/bin/node; then export PATH="$PWD/runtime/bin:$PATH"
elif ! command -v node >/dev/null || ! node_ok node; then
  say "Downloading Node.js $NODE_MAJOR"
  base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/sums"
  file="$(grep -o "node-v[0-9.]*-linux-$node_arch.tar.xz" "$tmp/sums" | head -1)"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" sums | sha256sum -c --quiet)
  rm -rf runtime && mkdir runtime
  tar -xJf "$tmp/$file" -C runtime --strip-components=1
  rm -rf "$tmp"
  export PATH="$PWD/runtime/bin:$PATH"
fi

if [ ! -x bin/mediamtx ] || [ "$(bin/mediamtx --version 2>/dev/null)" != "v$MEDIAMTX" ]; then
  say "Downloading MediaMTX $MEDIAMTX (receives OBS)"
  tmp="$(mktemp -d)"
  curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/v$MEDIAMTX/mediamtx_v${MEDIAMTX}_linux_$arch.tar.gz" -o "$tmp/mediamtx.tar.gz"
  echo "$sum  $tmp/mediamtx.tar.gz" | sha256sum -c --quiet
  mkdir -p bin
  tar -xzf "$tmp/mediamtx.tar.gz" -C bin
  rm -rf "$tmp"
fi

say "Installing the site"
npm ci --omit=dev --no-fund --no-audit
port="$(sed -n 's/^PORT=//p' .env)"

if [ -d /run/systemd/system ]; then
  user="${SUDO_USER:-$(id -un)}"
  if [ "$(id -u)" = 0 ]; then chown -R "$user" .; fi
  extra=""
  for group in render video; do if getent group "$group" >/dev/null; then extra="$extra $group"; fi; done
  as_root tee /etc/systemd/system/sejbosejbo.service >/dev/null <<UNIT
[Unit]
Description=SEJBOSEJBO.TV
After=network-online.target
Wants=network-online.target

[Service]
User=$user
SupplementaryGroups=$extra
WorkingDirectory=$PWD
ExecStart="$(command -v node)" --env-file-if-exists=.env server.js
Restart=always
# Time to save running recordings
KillMode=mixed
TimeoutStopSec=120

[Install]
WantedBy=multi-user.target
UNIT
  as_root systemctl daemon-reload
  as_root systemctl enable sejbosejbo
  as_root systemctl restart sejbosejbo
  echo "It starts with the computer. Log: journalctl -u sejbosejbo -f"
  finish "${port:-3030}"
else
  finish "${port:-3030}"
  echo "Start it with: PATH=\"$(dirname "$(command -v node)"):\$PATH\" npm start"
fi
