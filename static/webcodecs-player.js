// Lumbuz Drive WebCodecs + OffscreenCanvas + Web Audio Player
// - Gesture-safe unlockAudio() & suspended AudioContext fallback
// - Explicit AAC-LC AudioSpecificConfig + recoverable AudioDecoder
// - 4-frame (~85ms) PCM batching to reduce Web Audio node overhead in Tesla browser
// - Lockout-free _scheduleAudioBuffer() on PTS discontinuities & buffer underruns

class WebCodecsTSPlayer {
  constructor(canvasEl) {
    this.canvasEl = canvasEl;
    this.worker = null;
    this.audioCtx = null;
    this.gainNode = null;
    this.keepAliveOsc = null;
    this.audioDecoder = null;
    this.audioConfigKey = "";
    this.audioErrCount = 0;
    this.useDecodeAudioDataFallback = (typeof AudioDecoder === "undefined");

    this.activeSources = new Set();
    this.adtsBatch = [];
    this.adtsBatchPts = 0;

    this.pcmBatch = [];
    this.pcmFrames = 0;
    this.pcmPts = 0;
    this.pcmSr = 48000;
    this.pcmCh = 2;

    this.audioBaseCtxTime = null;
    this.audioBasePts = 0;
    this.nextPlayTime = 0;
    this.jitterLead = 0.70;
    this.bufferedAhead = 0;
    this.isStalled = false;
    this.clockTimer = 0;

    this.running = false;
    this.paused = true;
    this.isLive = false;
    this._volume = 1;
    this._muted = false;
    this.lastUiTime = 0;

    this.onReady = null;
    this.onStartOffset = null;
    this.onEnded = null;
    this.onError = null;
    this.onTimeUpdate = null;

    this._initWorker();
  }

  _initWorker() {
    if (this.worker) return;
    const offscreen = this.canvasEl.transferControlToOffscreen();
    this.worker = new Worker("/static/ts-worker.js?v=wc6-" + Date.now());
    this.worker.onmessage = (ev) => this._onWorkerMsg(ev.data || {});
    this.worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);
  }

  _ensureAudioCtx(forceResume = false) {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AC({ latencyHint: "playback" });
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this._muted ? 0 : this._volume;
      this.gainNode.connect(this.audioCtx.destination);
    }
    if (this.audioCtx.state === "suspended" && (forceResume || !this.paused)) {
      this.audioCtx.resume().catch(() => {});
    }
    if (!this.keepAliveOsc && this.audioCtx) {
      try {
        const osc = this.audioCtx.createOscillator();
        const g = this.audioCtx.createGain();
        osc.frequency.value = 30;
        g.gain.value = 0.00001;
        osc.connect(g);
        g.connect(this.audioCtx.destination);
        osc.start();
        this.keepAliveOsc = osc;
      } catch {}
    }
  }

  unlockAudio() {
    this._ensureAudioCtx(true);
  }

  _ensureAudioDecoder(sampleRate, channels, srIdx) {
    if (this.useDecodeAudioDataFallback) return false;
    const idx = (typeof srIdx === "number" && srIdx >= 0 && srIdx < 13) ? srIdx : 3;
    const ch = channels || 2;
    const sr = sampleRate || 48000;
    const key = `${sr}:${ch}:${idx}`;
    if (this.audioDecoder && this.audioDecoder.state === "configured" && this.audioConfigKey === key) {
      return true;
    }
    if (this.audioDecoder) {
      try { this.audioDecoder.close(); } catch {}
      this.audioDecoder = null;
    }
    try {
      const asc = new Uint8Array([
        (2 << 3) | ((idx >> 1) & 0x07),
        ((idx & 0x01) << 7) | ((ch & 0x0f) << 3),
      ]);
      const dec = new AudioDecoder({
        output: (audioData) => this._onDecodedAudioData(audioData),
        error: () => {
          if (dec === this.audioDecoder) {
            try { dec.close(); } catch {}
            this.audioDecoder = null;
            this.audioConfigKey = "";
          }
          this.audioErrCount++;
          if (this.audioErrCount >= 6) {
            this.useDecodeAudioDataFallback = true;
          }
        },
      });
      dec.configure({
        codec: "mp4a.40.2",
        sampleRate: sr,
        numberOfChannels: ch,
        description: asc,
      });
      this.audioDecoder = dec;
      this.audioConfigKey = key;
      return true;
    } catch (e) {
      this.audioErrCount++;
      if (this.audioErrCount >= 6) {
        this.useDecodeAudioDataFallback = true;
      }
      return false;
    }
  }

  _flushPcmBatch() {
    if (!this.pcmBatch.length || !this.audioCtx || !this.running) {
      this.pcmBatch = [];
      this.pcmFrames = 0;
      return;
    }
    const ch = this.pcmCh;
    const totalFrames = this.pcmFrames;
    const sr = this.pcmSr;
    const batchPts = this.pcmPts;
    const batch = this.pcmBatch;
    this.pcmBatch = [];
    this.pcmFrames = 0;

    const buf = this.audioCtx.createBuffer(ch, totalFrames, sr);
    for (let c = 0; c < ch; c++) {
      const out = buf.getChannelData(c);
      let off = 0;
      for (const chunk of batch) {
        out.set(chunk[c], off);
        off += chunk[c].length;
      }
    }
    this._scheduleAudioBuffer(buf, batchPts);
  }

  _onDecodedAudioData(audioData) {
    if (!this.running || !this.audioCtx) {
      try { audioData.close(); } catch {}
      return;
    }
    try {
      const chCount = audioData.numberOfChannels || 2;
      const frames = audioData.numberOfFrames;
      const sr = audioData.sampleRate || 48000;
      const ptsSec = (audioData.timestamp || 0) / 1e6;
      const isPlanar = (audioData.format || "").includes("planar");

      if (this.pcmBatch.length > 0 && (this.pcmSr !== sr || this.pcmCh !== chCount)) {
        this._flushPcmBatch();
      }

      const channelArrays = [];
      if (isPlanar) {
        for (let c = 0; c < chCount; c++) {
          const out = new Float32Array(frames);
          audioData.copyTo(out, { planeIndex: c, format: "f32-planar" });
          channelArrays.push(out);
        }
      } else {
        const tmp = new Float32Array(frames * chCount);
        audioData.copyTo(tmp, { planeIndex: 0, format: "f32" });
        for (let c = 0; c < chCount; c++) {
          const out = new Float32Array(frames);
          for (let i = 0; i < frames; i++) out[i] = tmp[i * chCount + c];
          channelArrays.push(out);
        }
      }

      if (this.pcmBatch.length === 0) {
        this.pcmPts = ptsSec;
        this.pcmSr = sr;
        this.pcmCh = chCount;
      }
      this.pcmBatch.push(channelArrays);
      this.pcmFrames += frames;

      const now = this.audioCtx.currentTime;
      const ahead = this.nextPlayTime > now ? (this.nextPlayTime - now) : 0;
      if (this.pcmFrames >= 4096 || ahead < 0.25) {
        this._flushPcmBatch();
      }
    } catch (e) {
      // ignore single frame glitch
    } finally {
      try { audioData.close(); } catch {}
    }
  }

  _scheduleAudioBuffer(buf, ptsSec) {
    if (!this.running || !this.audioCtx || !this.gainNode) return;
    const now = this.audioCtx.currentTime;

    if (this.audioBaseCtxTime === null) {
      this.nextPlayTime = now + this.jitterLead;
      this.audioBaseCtxTime = this.nextPlayTime;
      this.audioBasePts = ptsSec;
      this.isStalled = false;
    }

    if (this.nextPlayTime < now + 0.02) {
      this.jitterLead = Math.min(this.isLive ? 2.2 : 1.2, this.jitterLead + 0.30);
      this.nextPlayTime = now + (this.isLive ? Math.min(1.2, this.jitterLead * 0.65) : 0.35);
      this.audioBaseCtxTime = this.nextPlayTime;
      this.audioBasePts = ptsSec;
      this.isStalled = false;
    }

    const startAt = this.nextPlayTime;
    if (startAt - now > 12.0) return;

    const expectedTime = this.audioBaseCtxTime + (ptsSec - this.audioBasePts);
    if (Math.abs(startAt - expectedTime) > 0.45) {
      this.audioBaseCtxTime = startAt;
      this.audioBasePts = ptsSec;
    }

    const src = this.audioCtx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gainNode);
    this.nextPlayTime = startAt + buf.duration;

    this.activeSources.add(src);
    src.onended = () => this.activeSources.delete(src);
    try {
      src.start(startAt);
    } catch {
      this.activeSources.delete(src);
    }
  }

  _handleAudioFallback(adtsBuf, ptsSec) {
    if (this.adtsBatch.length === 0) this.adtsBatchPts = ptsSec;
    this.adtsBatch.push(new Uint8Array(adtsBuf));
    if (this.adtsBatch.length < 4) return;

    let total = 0;
    for (const b of this.adtsBatch) total += b.length;
    const merged = new Uint8Array(total);
    let off = 0;
    for (const b of this.adtsBatch) { merged.set(b, off); off += b.length; }
    const batchPts = this.adtsBatchPts;
    this.adtsBatch = [];

    if (!this.audioCtx) return;
    this.audioCtx.decodeAudioData(merged.buffer.slice(0), (decoded) => {
      if (this.running) this._scheduleAudioBuffer(decoded, batchPts);
    }, () => {});
  }

  _onWorkerMsg(msg) {
    if (!this.running && msg.type !== "error") return;
    if (msg.type === "audio") {
      this._ensureAudioCtx();
      if (!this.useDecodeAudioDataFallback && this._ensureAudioDecoder(msg.sampleRate, msg.channels, msg.srIdx)) {
        try {
          if (this.audioDecoder && this.audioDecoder.state === "configured" && this.audioDecoder.decodeQueueSize < 320) {
            this.audioDecoder.decode(new EncodedAudioChunk({
              type: "key",
              timestamp: Math.max(0, Math.round(msg.pts * 1e6)),
              data: new Uint8Array(msg.raw),
            }));
          }
        } catch {
          try { if (this.audioDecoder) this.audioDecoder.close(); } catch {}
          this.audioDecoder = null;
          this.audioConfigKey = "";
          this.audioErrCount++;
          if (this.audioErrCount >= 6) {
            this.useDecodeAudioDataFallback = true;
          }
          this._handleAudioFallback(msg.adts, msg.pts);
        }
      } else {
        this._handleAudioFallback(msg.adts, msg.pts);
      }
    } else if (msg.type === "start_offset") {
      if (this.onStartOffset) this.onStartOffset(msg.offset);
    } else if (msg.type === "ready") {
      if (this.onReady) this.onReady(msg);
    } else if (msg.type === "ended") {
      this._flushPcmBatch();
      if (this.onEnded) this.onEnded();
    } else if (msg.type === "error") {
      if (this.onError) this.onError(msg.message);
    }
  }

  _clearAudio() {
    for (const s of this.activeSources) {
      try { s.stop(); } catch {}
    }
    this.activeSources.clear();
    this.adtsBatch = [];
    this.adtsBatchPts = 0;
    this.pcmBatch = [];
    this.pcmFrames = 0;
    this.pcmPts = 0;
    this.pcmSr = 48000;
    this.pcmCh = 2;
    this.audioBaseCtxTime = null;
    this.audioBasePts = 0;
    this.nextPlayTime = 0;
    this.bufferedAhead = 0;
    this.isStalled = false;
    if (this.audioDecoder) {
      try { this.audioDecoder.close(); } catch {}
      this.audioDecoder = null;
      this.audioConfigKey = "";
    }
  }

  load(url, isLive = false) {
    this.stop();
    this.running = true;
    this.paused = false;
    this.isLive = !!isLive;
    this.jitterLead = this.isLive ? 1.25 : 0.65;
    this.audioErrCount = 0;
    this.useDecodeAudioDataFallback = (typeof AudioDecoder === "undefined");
    this.lastUiTime = 0;
    this._ensureAudioCtx(true);

    this.worker.postMessage({ type: "start", url, live: this.isLive });

    this.clockTimer = setInterval(() => {
      if (!this.running || this.paused) return;
      if (!this.audioCtx) return;
      if (this.audioCtx.state === "suspended") {
        this.audioCtx.resume().catch(() => {});
        if (this.worker) this.worker.postMessage({ type: "audio_suspended" });
        return;
      }
      if (this.audioBaseCtxTime !== null) {
        const now = this.audioCtx.currentTime;
        const bufferAhead = Math.max(0, this.nextPlayTime - now);
        this.bufferedAhead = bufferAhead;

        if (bufferAhead <= 0.005 && now > this.audioBaseCtxTime) {
          this.bufferedAhead = 0;
          if (!this.isStalled) {
            this.isStalled = true;
            this.worker.postMessage({ type: "stall", bufferAhead: 0 });
          }
          return;
        }

        this.isStalled = false;
        const audioPts = this.audioBasePts + (now - this.audioBaseCtxTime);
        this.worker.postMessage({ type: "clock", audioPts, bufferAhead });
        const uiTime = Math.max(0, audioPts - 1.0);
        this.lastUiTime = uiTime;
        if (this.onTimeUpdate) this.onTimeUpdate(uiTime);
      }
    }, 80);
  }

  play() {
    if (!this.running) return;
    this.paused = false;
    this._ensureAudioCtx(true);
    if (this.worker) this.worker.postMessage({ type: "resume" });
  }

  pause() {
    if (!this.running) return;
    this.paused = true;
    if (this.audioCtx && this.audioCtx.state === "running") {
      this.audioCtx.suspend().catch(() => {});
    }
    if (this.worker) this.worker.postMessage({ type: "pause" });
  }

  stop() {
    this.running = false;
    this.paused = true;
    clearInterval(this.clockTimer);
    this.clockTimer = 0;
    this._clearAudio();
    if (this.worker) this.worker.postMessage({ type: "stop" });
  }

  get currentTime() {
    if (this.audioCtx && this.audioBaseCtxTime !== null && !this.paused && this.audioCtx.state === "running") {
      return Math.max(0, (this.audioBasePts + (this.audioCtx.currentTime - this.audioBaseCtxTime)) - 1.0);
    }
    return this.lastUiTime;
  }

  get volume() { return this._volume; }
  set volume(v) {
    this._volume = Math.max(0, Math.min(1, v));
    if (this.gainNode) this.gainNode.gain.value = this._muted ? 0 : this._volume;
  }

  get muted() { return this._muted; }
  set muted(m) {
    this._muted = !!m;
    if (this.gainNode) this.gainNode.gain.value = this._muted ? 0 : this._volume;
  }
}

window.WebCodecsTSPlayer = WebCodecsTSPlayer;
