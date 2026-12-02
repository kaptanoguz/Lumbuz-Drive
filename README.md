# Lumbuz Drive (`drive.lumbuz.stream`)

Tesla Drive modu ve benzeri HTML `<video>`/`<audio>` MSE kısıtlı tarayıcılarda dahi tam ekran, akıcı görüntü ve temiz ses ile film/dizi/Canlı TV oynatmak için özelleştirilmiş Lumbuz sürümüdür.

## Mimari ve Temel Ayarlar

1. **Jessibuca Canvas + WebCodecs / WASM Oynatıcı:**
   - Görüntü her zaman doğrudan `<canvas>` üzerine çizilir (`useMSE: false`, `wcsUseVideoRender: false`, `useWCS: true`, `autoWasm: true`).
   - Sarıcı: [static/jessibuca-player.js](static/jessibuca-player.js), çekirdek kütüphane: [static/vendor/jessibuca/jessibuca.js](static/vendor/jessibuca/jessibuca.js) (`v3.3.27`, özelleştirilmiş `CommonDemux` 8-paket/tick döngüsü ile).
   - 1080p yayınlarda tam çerçeve ölçekleme [static/app.css](static/app.css) içindeki `canvas` kurallarıyla korunur.

2. **Özel `AudioWorklet` Ses Motoru (`48 kHz` / `192k` AAC):**
   - [static/jessibuca-audio-worklet.js](static/jessibuca-audio-worklet.js) (`LumbuzPcmPlayer`): Ana video iş parçacığından ayrı çalışan ses iş parçacığında ~120 ms ön arabellek, 64 örnekli tıklamasız fade-in/out ve taşma durumunda yumuşak crossfade sağlar (eski tarayıcılar için otomatik 2048 örnekli ring-buffer fallback içerir).
   - [homeflix/api.py](homeflix/api.py): VOD (`/stream/flv/...`) ve Canlı TV (`/stream/live_flv/...`) HTTP-FLV uç noktaları `48000 Hz`, `192k` stereo AAC ve yumuşatılmış `aresample=async=1:min_comp=0.015:min_hard_comp=0.200` filtresi kullanır.

3. **Canlı TV ve Türkiye Proxy Desteği:**
   - [homeflix/livetv.py](homeflix/livetv.py): Yayın çözümleme ve gerçek segment/coğrafi engel doğrulaması.
   - [homeflix/api.py](homeflix/api.py): Türkiye dışından engellenen kanallar (`medya.trt.com.tr`, `trt.daioncdn.net`, `tv8.daioncdn.net`, `dogus.daioncdn.net`, `turknet.ercdn.net`) için izole `LUMBUZ_LIVETV_PROXY=http://127.0.0.1:8888` (`proton-tr-vpn` Gluetun konteyneri) + OpenSSL HLS aktarım köprüsü kullanılır; film/VOD trafiği VPN'e girmez.

## Sunucu Kurulumu ve Geri Yükleme

1. Kodları `/opt/lumbuz-drive` altına alın ve Python sanal ortamını kurun:
   ```bash
   python3 -m venv /opt/lumbuz-drive/venv
   /opt/lumbuz-drive/venv/bin/pip install -r /opt/lumbuz-drive/requirements.txt
   ```
   *(Sunucuda `ffmpeg`, ayrıca YouTube klipleri için `yt-dlp` ve `deno` kurulu olmalıdır.)*
2. Ortam değişkenlerini [deploy/lumbuz-drive.env.example](deploy/lumbuz-drive.env.example) şablonundan `/etc/lumbuz/lumbuz-drive.env` dosyasına doldurun.
3. Gerekliyse Türkiye Canlı TV proxy konteynerini [deploy/proton-tr-vpn.compose.example.yml](deploy/proton-tr-vpn.compose.example.yml) şablonuyla başlatın (`127.0.0.1:8888`).
4. Systemd servisini [deploy/lumbuz-drive-player.service](deploy/lumbuz-drive-player.service) üzerinden kurup başlatın:
   ```bash
   sudo cp deploy/lumbuz-drive-player.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now lumbuz-drive-player.service
   ```
