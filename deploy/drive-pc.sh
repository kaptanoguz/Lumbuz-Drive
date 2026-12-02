#!/bin/bash
# Bilgisayarda bir kez çalıştır: Google Drive'a giriş yapar, Drive'da Lumbuz/Filmler ve Lumbuz/Diziler klasörlerini açar,
# Drive bağlantısını sunucuya kopyalar ve sunucuda drive-kur.sh'ı çalıştırır.
#   bash deploy/drive-pc.sh
# Tarayıcı açılır: Google hesabınla gir ve izin ver. Dosyalar özel kalır; hiçbir şey paylaşılmaz.
set -euo pipefail
cd "$(dirname "$0")/.."
REMOTE=lumbuzdrive
SERVER=${LUMBUZ_SERVER:-lumbuz-oracle}
command -v rclone >/dev/null || { echo "rclone yok: sudo apt install rclone"; exit 1; }

if ! rclone listremotes | grep -qx "$REMOTE:"; then
    echo "==> Google girişi (tarayıcı açılacak)"
    rclone config create "$REMOTE" drive scope=drive
fi
rclone about "$REMOTE:" | head -3
rclone mkdir "$REMOTE:Lumbuz/Filmler"
rclone mkdir "$REMOTE:Lumbuz/Diziler"

echo "==> Sunucuya kopyalanıyor ($SERVER)"
rclone config show "$REMOTE" | ssh "$SERVER" 'sudo install -m 600 /dev/stdin /etc/lumbuz/rclone-drive.conf'
rsync -a --delete --exclude .git --exclude data/ ./ "$SERVER:~/Lumbuz-Private/"
ssh "$SERVER" 'cd ~/Lumbuz-Private && sudo bash deploy/drive-kur.sh'
