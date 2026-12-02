#!/bin/bash
# Google Drive'ı Lumbuz'un ikinci deposu olarak bağlar (/srv/lumbuz/Drive, salt okunur).
#   sudo bash deploy/drive-kur.sh
# Önce /etc/lumbuz/rclone-drive.conf gerekir: içinde "lumbuzdrive" adlı, Google girişi yapılmış bir rclone
# bağlantısı. Bilgisayardaki deploy/drive-pc.sh bunu hazırlayıp sunucuya kopyalar.
# Tekrar çalıştırmak güvenlidir. Hetzner kutusuna (/srv/lumbuz/Depo) ve onun yüklemesine dokunmaz.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "sudo ile çalıştır: sudo bash deploy/drive-kur.sh"; exit 1; }
SRC="$(cd "$(dirname "$0")/.." && pwd)"
CONF=/etc/lumbuz/rclone-drive.conf
MNT=/srv/lumbuz/Drive

[ -f "$CONF" ] || { echo "$CONF yok. Önce bilgisayardan deploy/drive-pc.sh çalıştır."; exit 1; }
command -v rclone >/dev/null || { apt-get update -q; apt-get install -y -q rclone fuse3; }
rclone mount --help 2>/dev/null | grep -c -- '--vfs-read-ahead' >/dev/null || {
    echo "Sunucudaki rclone çok eski ($(rclone version | head -1)). Hetzner bağlantısını bozmamak için kendim güncellemiyorum."; exit 1; }
chown lumbuz: "$CONF"; chmod 600 "$CONF"   # rclone yenilenen Google anahtarını bu dosyaya yazar
grep -q '^user_allow_other' /etc/fuse.conf 2>/dev/null || echo user_allow_other >> /etc/fuse.conf
mkdir -p "$MNT"; chown lumbuz: "$MNT"

install -m 644 "$SRC/deploy/lumbuz-drive.service" "$SRC/deploy/lumbuz-drive-check.service" \
    "$SRC/deploy/lumbuz-drive-check.timer" /etc/systemd/system/
install -m 700 "$SRC/deploy/lumbuz-scan" /usr/local/bin/lumbuz-scan
systemctl daemon-reload
systemctl enable lumbuz-drive.service lumbuz-drive-check.timer
systemctl restart lumbuz-drive.service
systemctl start lumbuz-drive-check.timer

echo "==> Drive bağlanıyor"
for _ in $(seq 30); do mountpoint -q "$MNT" && break; sleep 2; done
mountpoint -q "$MNT" || { journalctl -u lumbuz-drive --no-pager -n 20; echo "Drive bağlanamadı."; exit 1; }
for d in Filmler Diziler; do
    timeout 30 ls "$MNT/$d" >/dev/null 2>&1 || { echo "Drive'da Lumbuz/$d klasörü yok. drive-pc.sh bunu açar."; exit 1; }
done

echo "==> Drive klasörleri Lumbuz kütüphanesine ekleniyor"
set -a; . /etc/lumbuz/lumbuz.env; set +a
sudo -u lumbuz --preserve-env /opt/lumbuz/venv/bin/python - "$MNT" <<'PY'
import json, sys
sys.path.insert(0, '/opt/lumbuz')
from homeflix.db import library_dirs, load_settings, save_settings
mnt, s, changed = sys.argv[1], load_settings(), {}
for kind, sub in (('movie', 'Filmler'), ('series', 'Diziler')):
    dirs = library_dirs(s, kind)
    if f'{mnt}/{sub}' not in dirs:
        changed[f'{kind}_dirs'] = json.dumps(dirs + [f'{mnt}/{sub}'], ensure_ascii=False)
    print(f"{sub}: " + ", ".join(json.loads(changed.get(f'{kind}_dirs', json.dumps(dirs)))))
if changed:
    save_settings(changed)
PY
lumbuz-scan || true
echo
echo "Drive bağlı: $MNT  (önbellek: /var/cache/lumbuz-drive, en fazla ${LUMBUZ_DRIVE_CACHE:-5G})"
echo "Drive'a yüklediğin filmler ve diziler 'sudo lumbuz-scan' sonrası sitede görünür."
