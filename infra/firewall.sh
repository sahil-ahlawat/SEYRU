#!/usr/bin/env bash
set -euo pipefail

# Minimal VM firewall baseline for Seyru + coturn (B01 / B03)
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp comment 'SSH'
ufw allow 443/tcp comment 'Seyru HTTPS/WSS'
ufw allow 3478/tcp comment 'coturn STUN/TURN TCP'
ufw allow 3478/udp comment 'coturn STUN/TURN UDP'
ufw allow 5349/tcp comment 'coturn TURNS TLS'
ufw allow 5349/udp comment 'coturn TURNS DTLS'
ufw allow 49152:49407/udp comment 'coturn relay media ports'
# Port 9443 (admin/moderation) MUST remain bound to 127.0.0.1 only.
ufw --force enable
ufw status verbose
