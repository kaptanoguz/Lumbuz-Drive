// Lumbuz Drive Jessibuca Player (HTTP-FLV + WebCodecs/WASM Auto-Fallback + Canvas + Web Audio)
// - Strictly renders to Canvas (useMSE: false, wcsUseVideoRender: false) so Tesla Drive mode never blocks video
// - Hardware WebCodecs (useWCS: true) on Chromium/Tesla with automatic WASM fallback (autoWasm: true) on iOS/Safari

class JessibucaDrivePlayer {
  constructor(containerEl) {
    this.containerEl = containerEl;
    this.jb = null;
    this.running = false;
    this.paused = true;
    this.isLive = false;
    this._volume = 1;
    this._muted = false;
    this._appliedMuted = null;
    this._appliedVol = null;
    this._loadSeq = 0;

    this.firstTs = null;
    this.lastUiTime = 0;
    this.lastTimeUpdateEmit = 0;
    this.bufferedAhead = 1.5;
    this.readySent = false;
    this._appliedMuted = null;
    this._appliedVol = null;
    this.videoWidth = 1280;
    this.videoHeight = 720;

    this.onReady = null;
    this.onStartOffset = null;
    this.onEnded = null;
    this.onError = null;
    this.onTimeUpdate = null;
  }

  _applyAudioState() {
    if (!this.jb) return;
    try {
      this.jb.audioResume();
      if (this._muted) {
        if (this._appliedMuted !== true) {
          this.jb.mute();
          this._appliedMuted = true;
          this._appliedVol = 0;
        }
      } else {
        const curVol = typeof this.jb.volume === "number" ? this.jb.volume : this._appliedVol;
        if (this._appliedMuted !== false || this._appliedVol !== this._volume || Math.abs((curVol ?? this._volume) - this._volume) > 0.01) {
          this.jb.setVolume(this._volume);
          this._appliedMuted = false;
          this._appliedVol = this._volume;
        }
      }
    } catch {}
  }

  unlockAudio() {
    this._applyAudioState();
  }

  _destroyCurrent() {
    const old = this.jb;
    this.jb = null;
    const prev = this._destroyPromise || Promise.resolve();
    this._destroyPromise = prev.then(async () => {
      if (old) {
        try { await old.destroy(); } catch {}
      }
      if (!this.jb && this.containerEl) {
        this.containerEl.innerHTML = "";
      }
    });
    return this._destroyPromise;
  }

  load(url, isLive = false) {
    const seq = ++this._loadSeq;
    this.running = true;
    this.paused = false;
    this.isLive = !!isLive;
    this.firstTs = null;
    this.lastUiTime = 0;
    this.lastTimeUpdateEmit = 0;
    this.readySent = false;

    const absUrl = new URL(url, window.location.origin).href;

    this._destroyCurrent().then(() => {
      if (seq !== this._loadSeq || !this.running) return;
      if (!window.Jessibuca) {
        if (this.onError) this.onError("Jessibuca library not loaded");
        return;
      }

      const jb = new window.Jessibuca({
        container: this.containerEl,
        decoder: "/static/vendor/jessibuca/decoder.js",
        videoBuffer: this.isLive ? 1.5 : 1.0,
        videoBufferDelay: this.isLive ? 2.5 : 1.5,
        isResize: true,
        isFullResize: false,
        isFlv: true,
        hasAudio: true,
        hasVideo: true,
        useMSE: false,
        useWCS: true,
        wcsUseVideoRender: false,
        autoWasm: true,
        wasmDecodeAudioSyncVideo: true,
        wasmDecodeErrorReplay: true,
        forceNoOffscreen: true,
        isNotMute: !this._muted,
        loadingTimeout: 20,
        heartTimeout: 15,
        loadingTimeoutReplay: this.isLive,
        loadingTimeoutReplayTimes: this.isLive ? 2 : 0,
        heartTimeoutReplay: this.isLive,
        heartTimeoutReplayTimes: this.isLive ? 4 : 0,
        showBandwidth: false,
        operateBtns: { fullscreen: false, screenshot: false, play: false, audio: false, record: false },
        hasControl: false,
        hiddenAutoPause: false,
        debug: false,
      });

      this.jb = jb;

      const emitReady = () => {
        if (seq !== this._loadSeq || !this.running || this.readySent) return;
        this.readySent = true;
        this._applyAudioState();
        if (this.onReady) this.onReady({ width: this.videoWidth, height: this.videoHeight });
      };

      jb.on("videoInfo", (info) => {
        if (seq !== this._loadSeq || !this.running) return;
        if (info && info.width) {
          this.videoWidth = info.width;
          this.videoHeight = info.height || this.videoHeight;
        }
        emitReady();
      });

      jb.on("start", () => {
        if (seq !== this._loadSeq || !this.running) return;
        this._applyAudioState();
        emitReady();
      });

      jb.on("play", () => {
        if (seq !== this._loadSeq || !this.running) return;
        this._applyAudioState();
      });

      jb.on("timeUpdate", (ts) => {
        if (seq !== this._loadSeq || !this.running || this.paused) return;
        if (!this.readySent) emitReady();
        if (typeof ts === "number" && isFinite(ts) && ts >= 0) {
          if (this.firstTs === null) this.firstTs = ts;
          const elapsed = Math.max(0, (ts - this.firstTs) / 1000);
          if (elapsed >= this.lastUiTime || Math.abs(elapsed - this.lastUiTime) < 5) {
            this.lastUiTime = elapsed;
          }
        }
        const now = performance.now();
        if (now - this.lastTimeUpdateEmit >= 120) {
          this.lastTimeUpdateEmit = now;
          if (this.onTimeUpdate) this.onTimeUpdate(this.lastUiTime);
        }
      });

      jb.on("error", (err) => {
        if (seq !== this._loadSeq || !this.running) return;
        const msg = typeof err === "string" ? err : (err?.message || String(err));
        if (!this.isLive && /fetch|close|eof|end/i.test(msg) && this.lastUiTime > 5) {
          if (this.onEnded) this.onEnded();
          return;
        }
        if (this.onError) this.onError(msg);
      });

      jb.on("loadingTimeout", () => {
        if (seq !== this._loadSeq || !this.running) return;
        if (!this.readySent && this.onError) this.onError("loadingTimeout");
      });

      jb.on("timeout", () => {
        if (seq !== this._loadSeq || !this.running) return;
        if (!this.isLive && this.lastUiTime > 5) {
          if (this.onEnded) this.onEnded();
          return;
        }
        if (!this.isLive && this.onError) this.onError("timeout");
      });

      jb.play(absUrl).then(() => {
        if (seq !== this._loadSeq || !this.running) return;
        this._applyAudioState();
      }).catch((e) => {
        if (seq !== this._loadSeq || !this.running) return;
        if (this.onError) this.onError(e?.message || String(e));
      });
    });
  }

  play() {
    this.paused = false;
    this._applyAudioState();
  }

  pause() {
    this.paused = true;
    if (this.jb) {
      try { const r = this.jb.pause(); if (r && r.catch) r.catch(() => {}); } catch {}
    }
  }

  stop() {
    this._loadSeq++;
    this.running = false;
    this.paused = true;
    this._destroyCurrent();
  }

  get currentTime() {
    return this.lastUiTime;
  }

  get volume() { return this._volume; }
  set volume(v) {
    this._volume = Math.max(0, Math.min(1, v));
    this._applyAudioState();
  }

  get muted() { return this._muted; }
  set muted(m) {
    this._muted = !!m;
    this._applyAudioState();
  }
}

window.JessibucaDrivePlayer = JessibucaDrivePlayer;
