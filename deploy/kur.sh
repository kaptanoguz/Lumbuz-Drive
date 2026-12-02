#!/bin/bash
# Online Lumbuz kurulumu (Ubuntu 22.04 / 24.04 bulut sunucu).
#   sudo bash deploy/kur.sh            ilk kurulum veya güncelleme
# Tekrar çalıştırmak güvenlidir: ayarlarına (/etc/lumbuz) ve kütüphaneye (/var/lib/lumbuz) dokunmaz.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "sudo ile çalıştır: sudo bash deploy/kur.sh"; exit 1; }
SRC="$(cd "$(dirname "$0")/.." && pwd)"

echo "==> Paketler"
apt-get update -q
apt-get install -y -q python3 python3-venv ffmpeg curl rsync ca-certificates

if ! command -v cloudflared >/dev/null; then
    echo "==> cloudflared (Cloudflare Tunnel)"
    mkdir -p --mode=0755 /usr/share/keyrings
    curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
    echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
        > /etc/apt/sources.list.d/cloudflared.list
    apt-get update -q && apt-get install -y -q cloudflared
fi

echo "==> Kullanıcı ve klasörler"
id lumbuz >/dev/null 2>&1 || useradd --system --home /var/lib/lumbuz --shell /usr/sbin/nologin lumbuz
mkdir -p /etc/lumbuz /var/lib/lumbuz /srv/lumbuz /opt/lumbuz
chown lumbuz: /var/lib/lumbuz /srv/lumbuz
[ -f /etc/lumbuz/lumbuz.env ] || install -m 640 -o root -g lumbuz "$SRC/deploy/lumbuz.env.example" /etc/lumbuz/lumbuz.env
# Eski ayar dosyalarında klip klasörü yok.
grep -q '^LUMBUZ_MUSIC_DIRS=' /etc/lumbuz/lumbuz.env || \
    sed -i 's|^LUMBUZ_SERIES_DIRS=.*|&\nLUMBUZ_MUSIC_DIRS=/srv/lumbuz/Klipler|' /etc/lumbuz/lumbuz.env

echo "==> Lumbuz uygulaması"
rsync -a --delete --exclude venv --exclude .git --exclude data --exclude secrets.json "$SRC/" /opt/lumbuz/
[ -x /opt/lumbuz/venv/bin/python ] || python3 -m venv /opt/lumbuz/venv
grep -v -i pywebview /opt/lumbuz/requirements.txt > /tmp/lumbuz-req.txt   # sunucuda pencere yok
/opt/lumbuz/venv/bin/pip install -q -r /tmp/lumbuz-req.txt
chown -R root: /opt/lumbuz

# Eski sürümlerdeki Proton Drive bağlantısı artık yok.
if [ -f /etc/systemd/system/lumbuz-proton.service ]; then
    systemctl disable --now lumbuz-proton.service 2>/dev/null || true
    rm -f /etc/systemd/system/lumbuz-proton.service
fi
install -m 644 "$SRC/deploy/lumbuz.service" /etc/systemd/system/
install -m 700 "$SRC/deploy/lumbuz-scan" /usr/local/bin/lumbuz-scan
install -m 700 "$SRC/deploy/lumbuz-log" /usr/local/bin/lumbuz-log
# Google Drive deposu (drive-kur.sh) kuruluysa onun dosyalarını da güncel tut. Çalışan bağlantıyı yeniden başlatmaz.
[ -f /etc/systemd/system/lumbuz-drive.service ] && install -m 644 "$SRC/deploy/lumbuz-drive.service" \
    "$SRC/deploy/lumbuz-drive-check.service" "$SRC/deploy/lumbuz-drive-check.timer" /etc/systemd/system/
systemctl daemon-reload

# Filmler, diziler ve klipler sunucunun kendi diskinde. Klasörleri yükleme yapan kullanıcıya (ör. ubuntu) veriyoruz; Lumbuz sadece okur.
OWNER="${SUDO_USER:-root}"
mkdir -p /srv/lumbuz/Filmler /srv/lumbuz/Diziler /srv/lumbuz/Klipler
chown "$OWNER": /srv/lumbuz/Filmler /srv/lumbuz/Diziler /srv/lumbuz/Klipler
chmod 755 /srv/lumbuz/Filmler /srv/lumbuz/Diziler /srv/lumbuz/Klipler
systemctl enable lumbuz.service
systemctl restart lumbuz.service
sleep 3
systemctl --no-pager --lines=5 status lumbuz.service || true
echo
echo "Lumbuz çalışıyor (sadece bu sunucudan: http://127.0.0.1:5000)."
echo "Filmler: /srv/lumbuz/Filmler   Diziler: /srv/lumbuz/Diziler   Klipler: /srv/lumbuz/Klipler   Boş disk: $(df -h --output=avail /srv | tail -1 | tr -d ' ')"
systemctl is-active --quiet cloudflared || echo "Cloudflare Tunnel henüz kurulu değil: sudo cloudflared service install <TOKEN>"
