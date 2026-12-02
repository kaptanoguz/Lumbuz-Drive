class LumbuzPcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = Math.max(48000, Math.ceil(sampleRate * 1.5));
    this.ring = [new Float32Array(this.cap), new Float32Array(this.cap)];
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;

    this.prebuffer = Math.floor(sampleRate * 0.12);
    this.maxBuffer = Math.floor(sampleRate * 0.65);
    this.trimTarget = Math.floor(sampleRate * 0.22);
    this.fadeLen = 64;

    this.primed = false;
    this.paused = false;
    this.fadeInPos = 0;
    this.pauseFadeLeft = 0;
    this.lastOut = new Float32Array(2);

    this.latestTs = 0;
    this.underruns = 0;
    this.overflows = 0;
    this.quanta = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.cmd === 'push') {
        this._push(msg.channels, msg.ts);
      } else if (msg.cmd === 'clear') {
        this.readPos = 0;
        this.writePos = 0;
        this.available = 0;
        this.primed = false;
        this.fadeInPos = 0;
        this.pauseFadeLeft = this.fadeLen;
      } else if (msg.cmd === 'pause') {
        const nextPaused = !!msg.paused;
        if (nextPaused && !this.paused) {
          this.pauseFadeLeft = this.fadeLen;
        } else if (!nextPaused && this.paused) {
          this.fadeInPos = 0;
        }
        this.paused = nextPaused;
      }
    };
  }

  _trimTo(target) {
    const drop = this.available - target;
    if (drop <= 0) return;
    const oldStart = this.readPos;
    const newStart = (oldStart + drop) % this.cap;
    const blend = Math.min(this.fadeLen, drop, target);
    for (let i = 0; i < blend; i++) {
      const a = (i + 1) / (blend + 1);
      const oi = (oldStart + i) % this.cap;
      const ni = (newStart + i) % this.cap;
      for (let c = 0; c < 2; c++) {
        this.ring[c][ni] = this.ring[c][oi] * (1 - a) + this.ring[c][ni] * a;
      }
    }
    this.readPos = newStart;
    this.available -= drop;
    this.overflows++;
  }

  _push(channels, ts) {
    if (!channels || !channels.length || !channels[0]) return;
    const len = channels[0].length | 0;
    if (len <= 0) return;
    if (typeof ts === 'number' && ts > 0) this.latestTs = ts;

    if (len >= this.cap) {
      const offset = len - this.trimTarget;
      this.readPos = 0;
      this.writePos = this.trimTarget;
      this.available = this.trimTarget;
      for (let c = 0; c < 2; c++) {
        const src = channels[c] || channels[0];
        this.ring[c].set(src.subarray(offset, len), 0);
      }
      this.overflows++;
      return;
    }

    if (this.available + len > this.cap) {
      this._trimTo(Math.max(0, this.trimTarget - len));
    }

    const first = Math.min(len, this.cap - this.writePos);
    for (let c = 0; c < 2; c++) {
      const src = channels[c] || channels[0];
      this.ring[c].set(src.subarray(0, first), this.writePos);
      if (first < len) {
        this.ring[c].set(src.subarray(first, len), 0);
      }
    }
    this.writePos = (this.writePos + len) % this.cap;
    this.available += len;

    if (this.available > this.maxBuffer) {
      this._trimTo(this.trimTarget);
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const chCount = out.length;
    const N = out[0].length;
    const useCh = chCount > 1 ? 2 : 1;

    if (this.paused) {
      for (let c = 0; c < chCount; c++) out[c].fill(0);
      if (this.pauseFadeLeft > 0) {
        const dec = Math.min(N, this.pauseFadeLeft);
        for (let i = 0; i < dec; i++) {
          const g = 1 - (i + 1) / (this.pauseFadeLeft + 1);
          for (let c = 0; c < useCh; c++) {
            out[c][i] = this.lastOut[c] * g;
          }
        }
        this.pauseFadeLeft -= dec;
        if (this.pauseFadeLeft <= 0) {
          this.lastOut[0] = 0;
          this.lastOut[1] = 0;
        }
      }
      this._maybeReport();
      return true;
    }

    if (!this.primed) {
      if (this.available >= this.prebuffer) {
        this.primed = true;
        this.fadeInPos = 0;
      } else {
        for (let c = 0; c < chCount; c++) out[c].fill(0);
        this.lastOut[0] = 0;
        this.lastOut[1] = 0;
        this._maybeReport();
        return true;
      }
    }

    if (this.available < N) {
      this.underruns++;
      for (let c = 0; c < chCount; c++) out[c].fill(0);
      const avail = this.available;
      if (avail > 0) {
        const fadeStart = Math.max(0, avail - this.fadeLen);
        const fadeTotal = Math.max(1, avail - fadeStart);
        for (let i = 0; i < avail; i++) {
          const idx = (this.readPos + i) % this.cap;
          const g = i >= fadeStart ? Math.max(0, 1 - (i - fadeStart + 1) / fadeTotal) : 1;
          for (let c = 0; c < useCh; c++) {
            out[c][i] = this.ring[c][idx] * g;
          }
        }
      } else {
        const dec = Math.min(N, this.fadeLen);
        for (let i = 0; i < dec; i++) {
          const g = 1 - (i + 1) / (dec + 1);
          for (let c = 0; c < useCh; c++) {
            out[c][i] = this.lastOut[c] * g;
          }
        }
      }
      this.available = 0;
      this.readPos = this.writePos;
      this.primed = false;
      this.lastOut[0] = 0;
      this.lastOut[1] = 0;
      this._maybeReport();
      return true;
    }

    const rp = this.readPos;
    const cap = this.cap;
    const fl = this.fadeLen;
    if (this.fadeInPos < fl) {
      for (let i = 0; i < N; i++) {
        const idx = (rp + i) % cap;
        let ramp = 1;
        if (this.fadeInPos < fl) {
          this.fadeInPos++;
          ramp = this.fadeInPos / fl;
        }
        for (let c = 0; c < useCh; c++) {
          const v = this.ring[c][idx] * ramp;
          out[c][i] = v;
          this.lastOut[c] = v;
        }
      }
    } else {
      for (let i = 0; i < N; i++) {
        const idx = (rp + i) % cap;
        for (let c = 0; c < useCh; c++) {
          const v = this.ring[c][idx];
          out[c][i] = v;
          this.lastOut[c] = v;
        }
      }
    }
    for (let c = useCh; c < chCount; c++) out[c].fill(0);

    this.readPos = (rp + N) % cap;
    this.available -= N;
    this._maybeReport();
    return true;
  }

  _maybeReport() {
    if (++this.quanta >= 64) {
      this.quanta = 0;
      const playTs = this.latestTs > 0
        ? Math.max(0, this.latestTs - Math.round((this.available / sampleRate) * 1000))
        : 0;
      this.port.postMessage({
        cmd: 'stats',
        ts: playTs,
        available: this.available,
        underruns: this.underruns,
        overflows: this.overflows,
        primed: this.primed,
      });
    }
  }
}

registerProcessor('lumbuz-pcm-player', LumbuzPcmPlayer);
