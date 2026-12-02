# Lumbuz Drive

> **[Türkçe](#türkçe)** · **[English](#english)**

Tesla Drive modu ve benzeri HTML `<video>` / `<audio>` MSE kısıtlı tarayıcılarda dahi tam çerçeve, kesintisiz görüntü ve temiz ses ile film, dizi ve Canlı TV oynatmak için özelleştirilmiş [Lumbuz](https://github.com/kaptanoguz/Lumbuz) sürümü.

A specialized [Lumbuz](https://github.com/kaptanoguz/Lumbuz) edition engineered for Tesla Drive Mode and restricted in-car browsers where standard HTML `<video>`/`<audio>` playback is blocked — delivering full-frame Canvas video and glitch-free `AudioWorklet` audio.

| Tesla D Sürüş Modunda Canlı TV · Live TV in Drive Mode (`D`) | Tesla Tarayıcısında Film Arşivi · Movies Library in Tesla |
| :---: | :---: |
| ![Tesla Drive Mode Live TV](docs/screenshots/tesla-drive-live.jpg) | ![Tesla Browser Movies](docs/screenshots/tesla-movies.jpg) |

---

## Türkçe

### Neden Lumbuz Drive?

Tesla tarayıcısı araç hareket halindeyken (`D`) standart `<video>` ve MSE tabanlı akışları engeller. **Lumbuz Drive**, akışı sunucu tarafında gerçek zamanlı HTTP-FLV'ye dönüştürüp tarayıcıda `<canvas>` ve Web Audio API üzerinden oynatarak hem filmlerde/dizilerde hem Canlı TV kanallarında sorunsuz deneyim sağlar.

### Mimari ve Öne Çıkan Ayarlar

1. **Jessibuca Canvas + WebCodecs / WASM Oynatıcı:**
   - Görüntü her zaman `<canvas>` üzerine çizilir (`useMSE: false`, `wcsUseVideoRender: false`). Masaüstü/Tesla Chromium tarayıcılarında donanım WebCodecs (`useWCS: true`), iOS/Safari gibi ortamlarda otomatik WASM fallback (`autoWasm: true`) devreye girer.
   - Sarıcı: [static/jessibuca-player.js](static/jessibuca-player.js) · Çekirdek kütüphane: [static/vendor/jessibuca/jessibuca.js](static/vendor/jessibuca/jessibuca.js) (`v3.3.27`).
   - `CommonDemux` döngüsü her 10 ms'de en fazla 8 hazır paketi işleyerek 50 fps yayınlarda ses/görüntü kuyruğunun daralmasını önler.
   - 1080p yayınlarda köşeye sıkışma olmaması için [static/app.css](static/app.css) içindeki tam çerçeve ölçekleme kuralları (`transform: none`, `object-fit: contain`) uygulanır.

2. **Özel `AudioWorklet` Ses Motoru (`48 kHz` / `192k` AAC):**
   - [static/jessibuca-audio-worklet.js](static/jessibuca-audio-worklet.js) (`LumbuzPcmPlayer`): Ana video iş parçacığından tamamen ayrı ses iş parçacığında çalışır; ~120 ms ön arabellek (`prebuffer`), 64 örnekli tıklamasız fade-in/out ve taşmalarda yumuşak crossfade uygular (eski tarayıcılar için otomatik 2048 örnekli ring-buffer fallback içerir).
   - [homeflix/api.py](homeflix/api.py): VOD (`/stream/flv/...`) ve Canlı TV (`/stream/live_flv/...`) uç noktaları tarayıcının yerel `AudioContext` hızıyla doğrudan eşleşen **`48000 Hz`**, **`192k`** stereo AAC ve yumuşatılmış `aresample=async=1:min_comp=0.015:min_hard_comp=0.200` filtresi kullanır.

3. **Canlı TV ve İsteğe Bağlı Coğrafi Kısıt Proxy Desteği:**
   - [homeflix/livetv.py](homeflix/livetv.py): Gerçek segment ve coğrafi engel doğrulamasıyla çalışan kanal çözümleme.
   - Yalnızca bölgesel erişim engeli olan Canlı TV kanalları için `LUMBUZ_LIVETV_PROXY=http://127.0.0.1:8888` ortam değişkeni desteklenir; film/dizi/VOD trafiği doğrudan sunucudan akar.

### Sunucu Kurulumu

1. Depoyu sunucuda `/opt/lumbuz-drive` dizinine alın ve Python sanal ortamını kurun:
   ```bash
   python3 -m venv /opt/lumbuz-drive/venv
   /opt/lumbuz-drive/venv/bin/pip install -r /opt/lumbuz-drive/requirements.txt
   ```
   *(Sunucuda `ffmpeg`, ayrıca YouTube klipleri için `yt-dlp` ve `deno` kurulu olmalıdır.)*
2. [deploy/lumbuz-drive.env.example](deploy/lumbuz-drive.env.example) şablonunu `/etc/lumbuz/lumbuz-drive.env` olarak kopyalayıp kendi API anahtarlarınız, şifreniz ve dizinlerinizle doldurun.
3. İsteğe bağlı olarak bölgesel Canlı TV kanalları için yerel bir HTTP proxy çalıştırıyorsanız [deploy/proton-tr-vpn.compose.example.yml](deploy/proton-tr-vpn.compose.example.yml) şablonunu referans alabilirsiniz.
4. Systemd servisini kurup başlatın:
   ```bash
   sudo cp deploy/lumbuz-drive-player.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now lumbuz-drive-player.service
   ```

---

## English

### Why Lumbuz Drive?

Tesla's in-car browser blocks standard `<video>` and MSE playback as soon as the vehicle shifts into Drive (`D`). **Lumbuz Drive** transmuxes/transcodes VOD and Live TV into real-time HTTP-FLV streams on the server and renders video onto `<canvas>` with an isolated Web Audio `AudioWorklet` pipeline, bypassing Drive-mode restrictions cleanly without losing A/V sync.

### Architecture & Key Settings

1. **Jessibuca Canvas + WebCodecs / WASM Player:**
   - Video is always drawn onto `<canvas>` (`useMSE: false`, `wcsUseVideoRender: false`), using hardware WebCodecs (`useWCS: true`) on Chromium/Tesla and automatic WASM fallback (`autoWasm: true`) on iOS/Safari.
   - Wrapper: [static/jessibuca-player.js](static/jessibuca-player.js) · Core: [static/vendor/jessibuca/jessibuca.js](static/vendor/jessibuca/jessibuca.js) (`v3.3.27`).
   - `CommonDemux` drains up to 8 ready packets per 10 ms tick to keep 50 fps Live TV streams fed smoothly.
   - CSS canvas rules in [static/app.css](static/app.css) enforce proper full-frame aspect scaling on 1080p feeds.

2. **Dedicated `AudioWorklet` Audio Engine (`48 kHz` / `192k` AAC):**
   - [static/jessibuca-audio-worklet.js](static/jessibuca-audio-worklet.js) (`LumbuzPcmPlayer`): Offloads audio playback from the main UI/canvas thread with a pre-allocated Float32 circular ring buffer, ~120 ms jitter prebuffer, 64-sample click-free fade-in/out, and smooth overflow crossfading (with an automatic 2048-sample ring-buffer fallback for older browsers).
   - [homeflix/api.py](homeflix/api.py): Both VOD (`/stream/flv/...`) and Live TV (`/stream/live_flv/...`) FLV endpoints output native **`48000 Hz`**, **`192k`** stereo AAC with gentle drift compensation (`aresample=async=1:min_comp=0.015:min_hard_comp=0.200`), matching the browser `AudioContext` sample rate to prevent double resampling.

3. **Live TV & Optional Isolated HTTP Proxy:**
   - [homeflix/livetv.py](homeflix/livetv.py): Channel resolution with real segment/geo-block checks.
   - Optional `LUMBUZ_LIVETV_PROXY=http://127.0.0.1:8888` routes only geo-restricted Live TV streams over an isolated proxy while leaving all VOD traffic untouched.

### Server Setup

1. Clone into `/opt/lumbuz-drive` and create the Python virtual environment:
   ```bash
   python3 -m venv /opt/lumbuz-drive/venv
   /opt/lumbuz-drive/venv/bin/pip install -r /opt/lumbuz-drive/requirements.txt
   ```
   *(Requires `ffmpeg`, plus `yt-dlp` and `deno` if you use YouTube music clip downloads.)*
2. Copy [deploy/lumbuz-drive.env.example](deploy/lumbuz-drive.env.example) to `/etc/lumbuz/lumbuz-drive.env` and configure your passwords, API keys, and media folders.
3. Optionally reference [deploy/proton-tr-vpn.compose.example.yml](deploy/proton-tr-vpn.compose.example.yml) if you want an isolated local HTTP proxy for geo-blocked Live TV channels.
4. Install and start the systemd service:
   ```bash
   sudo cp deploy/lumbuz-drive-player.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now lumbuz-drive-player.service
   ```

---

## Lisans · License

GPL-3.0 — Bkz. [LICENSE](LICENSE) / See [LICENSE](LICENSE).
