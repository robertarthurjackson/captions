#!/bin/sh
# Run with sudo on the server: sudo sh /home/household/projects/captions/deploy/install.sh
set -e
D=/home/household/projects/captions
install -d -o household -g household /home/household/logs
cp "$D/deploy/captions.service" /etc/systemd/system/
systemctl daemon-reload
# hand over from any hand-started copy
pkill -u household -f "projects/captions/server.py" 2>/dev/null || true
sleep 1
systemctl enable --now captions
sleep 1
systemctl --no-pager status captions | head -8
curl -fsS -o /dev/null -w "captions http %{http_code}\n" http://127.0.0.1:8099/
