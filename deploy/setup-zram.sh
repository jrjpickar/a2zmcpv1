#!/usr/bin/env bash
# Persist a high-priority compressed swap device across reboots.
set -Eeuo pipefail
trap 'echo "setup-zram.sh line $LINENO failed" >&2' ERR

sudo tee /usr/local/sbin/a2z-zram >/dev/null <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
swaps=$(swapon --show=NAME --noheadings)
if awk '$1 == "/dev/zram0" { found=1 } END { exit !found }' <<<"$swaps"; then exit 0; fi
modprobe zram
size=$(awk '$1 == "MemTotal:" { printf "%.0f", $2 * 512 }' /proc/meminfo)
test "$size" -gt 0
zramctl --reset /dev/zram0
zramctl --algorithm zstd --size "$size" /dev/zram0
mkswap /dev/zram0
swapon --priority 100 /dev/zram0
SCRIPT
sudo chmod 0755 /usr/local/sbin/a2z-zram
sudo tee /etc/systemd/system/a2z-zram.service >/dev/null <<'UNIT'
[Unit]
Description=A2Z compressed swap
After=systemd-modules-load.service
Before=swap.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/a2z-zram

[Install]
WantedBy=swap.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now a2z-zram.service
