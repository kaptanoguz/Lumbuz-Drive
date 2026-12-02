// Lumbuz Drive WebCodecs MPEG-TS Worker (H.264 VideoDecoder + OffscreenCanvas + ADTS AAC Demuxer)
// - Worker-side backpressure for BOTH VOD & Live TV (prevents decoder/buffer overflow & frame drops)
// - 90kHz PTS discontinuity recovery + Open-GOP keyframe fallback + auto VideoDecoder recovery
// - AudioContext suspension resilient clock (never deadlocks video if AudioContext is suspended)

let canvas = null;
let ctx = null;
let abortCtrl = null;
let decoder = null;
let running = false;
let paused = false;
let stalled = false;
let isLive = false;

let videoQueue = [];
let videoBase90k = null;
let audioBase90k = null;
let videoOffsetSec = 0;
let audioOffsetSec = 0;
let lastRawVideoPts90k = null;
let lastRawAudioPts90k = null;
let lastNormVideoPts = 1.0;
let lastNormAudioPts = 1.0;
let lastScheduledAudioPts = 1.0;

let gotKeyframe = false;
let nonIdrSinceReset = 0;
let spsNal = null;
let ppsNal = null;
let avcCKey = "";
let readySent = false;
let videoErrCount = 0;
let lastVideoErrWindow = 0;

// Master clock & buffer telemetry synced from main-thread AudioContext
let audioAnchorPts = null;
let audioAnchorWall = 0;
let audioBufferAhead = 0;
let fallbackStartWall = 0;
let fallbackStartPts = 0;
let lastDrawnPts = 1.0;
let presentTimer = 0;

// MPEG-TS demux state
let tsRemainder = new Uint8Array(0);
let pesBuffers = new Map();

const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function nowSec() {
  return performance.now() / 1000;
}

function hex2(b) {
  return b.toString(16).padStart(2, "0");
}

function bytesToHex(arr) {
  let s = "";
  for (let i = 0; i < arr.length; i++) s += hex2(arr[i]);
  return s;
}

function ptsDiff90k(a, b) {
  let d = a - b;
  if (d < -4294967296) d += 8589934592;
  else if (d > 4294967296) d -= 8589934592;
  return d;
}

function resetState() {
  running = false;
  paused = false;
  stalled = false;
  if (abortCtrl) {
    try { abortCtrl.abort(); } catch {}
    abortCtrl = null;
  }
  clearTimeout(presentTimer);
  presentTimer = 0;
  for (const f of videoQueue) {
    try { f.close(); } catch {}
  }
  videoQueue = [];
  if (decoder) {
    try { decoder.close(); } catch {}
    decoder = null;
  }
  videoBase90k = null;
  audioBase90k = null;
  videoOffsetSec = 0;
  audioOffsetSec = 0;
  lastRawVideoPts90k = null;
  lastRawAudioPts90k = null;
  lastNormVideoPts = 1.0;
  lastNormAudioPts = 1.0;
  lastScheduledAudioPts = 1.0;

  gotKeyframe = false;
  nonIdrSinceReset = 0;
  spsNal = null;
  ppsNal = null;
  avcCKey = "";
  readySent = false;
  videoErrCount = 0;
  lastVideoErrWindow = 0;

  audioAnchorPts = null;
  audioAnchorWall = 0;
  audioBufferAhead = 0;
  fallbackStartWall = 0;
  fallbackStartPts = 0;
  lastDrawnPts = 1.0;
  tsRemainder = new Uint8Array(0);
  pesBuffers.clear();
}

function buildAvcC(sps, pps) {
  const out = new Uint8Array(11 + sps.length + pps.length);
  let o = 0;
  out[o++] = 1;
  out[o++] = sps[1];
  out[o++] = sps[2];
  out[o++] = sps[3];
  out[o++] = 0xff;
  out[o++] = 0xe1;
  out[o++] = (sps.length >> 8) & 0xff;
  out[o++] = sps.length & 0xff;
  out.set(sps, o); o += sps.length;
  out[o++] = 1;
  out[o++] = (pps.length >> 8) & 0xff;
  out[o++] = pps.length & 0xff;
  out.set(pps, o);
  return out;
}

function recoverVideoDecoder(errMsg) {
  const t = nowSec();
  if (t - lastVideoErrWindow > 15) {
    videoErrCount = 0;
    lastVideoErrWindow = t;
  }
  videoErrCount++;
  if (decoder) {
    try { decoder.close(); } catch {}
    decoder = null;
  }
  avcCKey = "";
  gotKeyframe = false;
  nonIdrSinceReset = 0;
  for (const f of videoQueue) {
    try { f.close(); } catch {}
  }
  videoQueue = [];
  if (videoErrCount > 3 && running) {
    postMessage({ type: "error", message: "VideoDecoder: " + errMsg });
  }
}

function ensureVideoDecoder() {
  if (!spsNal || !ppsNal || spsNal.length < 4) return false;
  const fullKey = bytesToHex(spsNal) + ":" + bytesToHex(ppsNal);
  if (decoder && decoder.state === "configured" && avcCKey === fullKey) return true;
  if (decoder) {
    try { decoder.close(); } catch {}
    decoder = null;
  }
  const codec = `avc1.${hex2(spsNal[1])}${hex2(spsNal[2])}${hex2(spsNal[3])}`;
  try {
    const dec = new VideoDecoder({
      output: (frame) => {
        if (!running) {
          try { frame.close(); } catch {}
          return;
        }
        while (videoQueue.length >= 48) {
          const drop = videoQueue.shift();
          try { drop.close(); } catch {}
        }
        videoQueue.push(frame);
        let i = videoQueue.length - 1;
        while (i > 0 && videoQueue[i].timestamp < videoQueue[i - 1].timestamp) {
          const tmp = videoQueue[i];
          videoQueue[i] = videoQueue[i - 1];
          videoQueue[i - 1] = tmp;
          i--;
        }
      },
      error: (err) => {
        if (dec === decoder) {
          recoverVideoDecoder(err?.message || String(err));
        }
      }
    });
    const avcC = buildAvcC(spsNal, ppsNal);
    dec.configure({
      codec,
      description: avcC,
      optimizeForLatency: false,
    });
    decoder = dec;
    avcCKey = fullKey;
    gotKeyframe = false;
    nonIdrSinceReset = 0;
    return true;
  } catch (err) {
    recoverVideoDecoder(err?.message || String(err));
    return false;
  }
}

function splitAnnexB(buf) {
  const nals = [];
  const len = buf.length;
  let i = 0;
  let start = -1;
  while (i < len - 2) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      let scLen = 0;
      if (buf[i + 2] === 1) scLen = 3;
      else if (i + 3 < len && buf[i + 2] === 0 && buf[i + 3] === 1) scLen = 4;
      if (scLen > 0) {
        if (start >= 0 && i > start) nals.push(buf.subarray(start, i));
        i += scLen;
        start = i;
        continue;
      }
    }
    i++;
  }
  if (start >= 0 && start < len) nals.push(buf.subarray(start, len));
  return nals;
}

function handleVideoPES(payload, ptsSec) {
  const nals = splitAnnexB(payload);
  if (!nals.length) return;

  let hasIdr = false;
  let hasSps = false;
  let hasPps = false;
  const vclNals = [];
  for (const nal of nals) {
    if (!nal.length) continue;
    const ntype = nal[0] & 0x1f;
    if (ntype === 7) { spsNal = new Uint8Array(nal); hasSps = true; }
    else if (ntype === 8) { ppsNal = new Uint8Array(nal); hasPps = true; }
    else if (ntype === 5) { hasIdr = true; vclNals.push(nal); }
    else if (ntype >= 1 && ntype <= 4) vclNals.push(nal);
  }

  if (!vclNals.length) return;
  if (!ensureVideoDecoder()) return;

  let isKey = hasIdr;
  if (!gotKeyframe) {
    if (!hasIdr) {
      nonIdrSinceReset++;
      if (hasSps && hasPps && nonIdrSinceReset >= 50) {
        isKey = true;
      } else {
        return;
      }
    }
    gotKeyframe = true;
    nonIdrSinceReset = 0;
  }

  let total = 0;
  for (const n of vclNals) total += 4 + n.length;
  const avcc = new Uint8Array(total);
  let off = 0;
  for (const n of vclNals) {
    const l = n.length;
    avcc[off++] = (l >>> 24) & 0xff;
    avcc[off++] = (l >>> 16) & 0xff;
    avcc[off++] = (l >>> 8) & 0xff;
    avcc[off++] = l & 0xff;
    avcc.set(n, off);
    off += l;
  }

  try {
    if (decoder && decoder.state === "configured") {
      decoder.decode(new EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp: Math.max(0, Math.round(ptsSec * 1e6)),
        data: avcc,
      }));
    }
  } catch (e) {
    gotKeyframe = false;
    nonIdrSinceReset = 0;
  }
}

function handleAudioPES(payload, ptsSec) {
  let i = 0;
  let frameIdx = 0;
  const len = payload.length;
  while (i + 7 <= len) {
    if (payload[i] !== 0xff || (payload[i + 1] & 0xf0) !== 0xf0) {
      i++;
      continue;
    }
    const frameLen = ((payload[i + 3] & 0x03) << 11) | (payload[i + 4] << 3) | ((payload[i + 5] & 0xe0) >>> 5);
    const headerLen = (payload[i + 1] & 0x01) ? 7 : 9;
    if (frameLen <= headerLen || i + frameLen > len) break;

    const srIdx = (payload[i + 2] & 0x3c) >>> 2;
    const sampleRate = ADTS_RATES[srIdx] || 48000;
    const channels = (((payload[i + 2] & 0x01) << 2) | ((payload[i + 3] & 0xc0) >>> 6)) || 2;

    const framePts = ptsSec + (frameIdx * 1024) / sampleRate;
    lastScheduledAudioPts = framePts + 1024 / sampleRate;
    const fullAdts = payload.slice(i, i + frameLen);
    const rawAac = payload.slice(i + headerLen, i + frameLen);

    postMessage({
      type: "audio",
      pts: framePts,
      sampleRate,
      srIdx,
      channels,
      adts: fullAdts.buffer,
      raw: rawAac.buffer,
    }, [fullAdts.buffer, rawAac.buffer]);

    i += frameLen;
    frameIdx++;
  }
}

function parsePTS(buf, offset) {
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const b3 = buf[offset + 3];
  const b4 = buf[offset + 4];
  return (
    ((b0 & 0x0e) * 536870912) +
    ((b1 & 0xff) * 4194304) +
    ((b2 & 0xfe) * 16384) +
    ((b3 & 0xff) * 128) +
    ((b4 & 0xfe) >>> 1)
  );
}

function normalizePTS(rawPts, isVideo) {
  if (isVideo) {
    if (videoBase90k === null) {
      if (audioBase90k !== null && Math.abs(ptsDiff90k(rawPts, audioBase90k)) < 450000) {
        videoBase90k = audioBase90k;
      } else {
        videoBase90k = rawPts;
      }
    }
    if (isLive && lastRawVideoPts90k !== null) {
      const jumpSec = ptsDiff90k(rawPts, lastRawVideoPts90k) / 90000;
      if (Math.abs(jumpSec) > 5.0) {
        const rawSec = ptsDiff90k(rawPts, videoBase90k) / 90000;
        videoOffsetSec = (lastNormVideoPts + 0.04) - (1.0 + rawSec);
      }
    }
    lastRawVideoPts90k = rawPts;
    const norm = Math.max(0, 1.0 + ptsDiff90k(rawPts, videoBase90k) / 90000 + videoOffsetSec);
    lastNormVideoPts = norm;
    return norm;
  } else {
    if (audioBase90k === null) {
      if (videoBase90k !== null && Math.abs(ptsDiff90k(rawPts, videoBase90k)) < 450000) {
        audioBase90k = videoBase90k;
      } else {
        audioBase90k = rawPts;
      }
    }
    if (isLive && lastRawAudioPts90k !== null) {
      const jumpSec = ptsDiff90k(rawPts, lastRawAudioPts90k) / 90000;
      if (Math.abs(jumpSec) > 5.0) {
        const rawSec = ptsDiff90k(rawPts, audioBase90k) / 90000;
        const cont = Math.max(lastNormAudioPts, lastScheduledAudioPts);
        audioOffsetSec = (cont + 0.02133) - (1.0 + rawSec);
      }
    }
    lastRawAudioPts90k = rawPts;
    const norm = Math.max(0, 1.0 + ptsDiff90k(rawPts, audioBase90k) / 90000 + audioOffsetSec);
    lastNormAudioPts = norm;
    return norm;
  }
}

function flushPES(pid) {
  const entry = pesBuffers.get(pid);
  if (!entry || entry.total < 9) {
    pesBuffers.delete(pid);
    return;
  }
  const full = new Uint8Array(entry.total);
  let off = 0;
  for (const c of entry.chunks) {
    full.set(c, off);
    off += c.length;
  }
  pesBuffers.delete(pid);

  if (full[0] !== 0 || full[1] !== 0 || full[2] !== 1) return;
  const streamId = full[3];
  const isVideo = streamId >= 0xe0 && streamId <= 0xef;
  const isAudio = streamId >= 0xc0 && streamId <= 0xdf;
  if (!isVideo && !isAudio) return;

  const flags = full[7];
  const headerDataLen = full[8];
  const payloadStart = 9 + headerDataLen;
  if (payloadStart >= full.length) return;

  let ptsSec;
  if ((flags & 0x80) && payloadStart >= 14) {
    const rawPts = parsePTS(full, 9);
    ptsSec = normalizePTS(rawPts, isVideo);
  } else if (isVideo) {
    ptsSec = lastNormVideoPts + 0.04;
    lastNormVideoPts = ptsSec;
  } else {
    ptsSec = Math.max(lastNormAudioPts, lastScheduledAudioPts) + 0.02133;
    lastNormAudioPts = ptsSec;
  }

  const payload = full.subarray(payloadStart);
  if (isVideo) handleVideoPES(payload, ptsSec);
  else handleAudioPES(payload, ptsSec);
}

function feedTS(chunk) {
  let buf;
  if (tsRemainder.length > 0) {
    buf = new Uint8Array(tsRemainder.length + chunk.length);
    buf.set(tsRemainder, 0);
    buf.set(chunk, tsRemainder.length);
  } else {
    buf = chunk;
  }

  let off = 0;
  const len = buf.length;
  while (off + 188 <= len) {
    if (buf[off] !== 0x47) { off++; continue; }
    if (off + 376 <= len && buf[off + 188] !== 0x47) { off++; continue; }

    const pusi = (buf[off + 1] & 0x40) !== 0;
    const pid = ((buf[off + 1] & 0x1f) << 8) | buf[off + 2];
    const afc = (buf[off + 3] & 0x30) >>> 4;

    if (pid !== 0 && pid !== 0x1fff && (afc === 1 || afc === 3)) {
      let payloadOff = off + 4;
      if (afc === 3) payloadOff = off + 5 + buf[off + 4];
      if (payloadOff < off + 188) {
        if (pusi) {
          flushPES(pid);
          if (payloadOff + 4 <= off + 188 &&
              buf[payloadOff] === 0 && buf[payloadOff + 1] === 0 && buf[payloadOff + 2] === 1) {
            const sid = buf[payloadOff + 3];
            if ((sid >= 0xe0 && sid <= 0xef) || (sid >= 0xc0 && sid <= 0xdf)) {
              const slice = buf.slice(payloadOff, off + 188);
              pesBuffers.set(pid, { chunks: [slice], total: slice.length });
            }
          }
        } else {
          const entry = pesBuffers.get(pid);
          if (entry) {
            const slice = buf.slice(payloadOff, off + 188);
            entry.chunks.push(slice);
            entry.total += slice.length;
          }
        }
      }
    }
    off += 188;
  }
  tsRemainder = off < len ? buf.slice(off) : new Uint8Array(0);
}

function getMediaClock() {
  const t = nowSec();
  if (audioAnchorPts !== null && (t - audioAnchorWall) < 2.5) {
    return audioAnchorPts + (t - audioAnchorWall);
  }
  if (!fallbackStartWall) return null;
  return fallbackStartPts + Math.max(0, t - fallbackStartWall);
}

function presentTick() {
  if (!running) return;
  presentTimer = setTimeout(presentTick, 12);
  if (paused || stalled || !ctx || videoQueue.length === 0) return;

  if (audioAnchorPts === null) {
    if (videoQueue.length < 10) return;
    if (!fallbackStartWall) {
      fallbackStartWall = nowSec() + 0.35;
      fallbackStartPts = videoQueue[0].timestamp / 1e6;
    }
  }

  let clock = getMediaClock();
  if (clock === null) return;

  if (audioAnchorPts === null && videoQueue.length >= 15 && (videoQueue[0].timestamp / 1e6) > clock + 5.0) {
    fallbackStartPts = videoQueue[0].timestamp / 1e6;
    fallbackStartWall = nowSec();
    clock = fallbackStartPts;
  }

  let drawFrame = null;
  while (videoQueue.length > 0) {
    const f = videoQueue[0];
    const fPts = f.timestamp / 1e6;
    if (fPts <= clock + 0.015) {
      videoQueue.shift();
      if (drawFrame) {
        try { drawFrame.close(); } catch {}
      }
      drawFrame = f;
    } else {
      break;
    }
  }

  if (drawFrame) {
    const w = drawFrame.displayWidth || drawFrame.codedWidth || 960;
    const h = drawFrame.displayHeight || drawFrame.codedHeight || 540;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.drawImage(drawFrame, 0, 0, w, h);
    lastDrawnPts = drawFrame.timestamp / 1e6;
    try { drawFrame.close(); } catch {}

    if (!readySent) {
      readySent = true;
      postMessage({ type: "ready", width: w, height: h });
    }
  }
}

function shouldThrottle() {
  if (paused) return true;
  if (stalled || audioBufferAhead < 1.5 || (nowSec() - audioAnchorWall) > 0.6) return false;
  if (decoder && decoder.decodeQueueSize > 12) return true;
  if (videoQueue.length >= 36) return true;
  if (audioBufferAhead > 3.2) return true;
  return false;
}

async function startFetch(url) {
  abortCtrl = new AbortController();
  try {
    const res = await fetch(url, { signal: abortCtrl.signal, credentials: "same-origin" });
    if (!res.ok || !res.body) {
      postMessage({ type: "error", message: `HTTP ${res.status}` });
      return;
    }
    const hdrStart = res.headers.get("X-Stream-Start");
    if (hdrStart !== null) {
      const parsed = parseFloat(hdrStart);
      if (!isNaN(parsed)) postMessage({ type: "start_offset", offset: parsed });
    }
    const reader = res.body.getReader();
    while (running) {
      while (running && shouldThrottle()) {
        await new Promise(r => setTimeout(r, 25));
      }
      if (!running) break;
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length) {
        feedTS(value);
      }
    }
    if (running) postMessage({ type: "ended" });
  } catch (err) {
    if (running && err?.name !== "AbortError") {
      postMessage({ type: "error", message: err?.message || String(err) });
    }
  }
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type === "init") {
    canvas = msg.canvas;
    ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
  } else if (msg.type === "start") {
    resetState();
    running = true;
    isLive = !!msg.live;
    presentTimer = setTimeout(presentTick, 12);
    startFetch(msg.url);
  } else if (msg.type === "pause") {
    paused = true;
  } else if (msg.type === "resume") {
    paused = false;
    stalled = false;
    fallbackStartWall = nowSec();
    fallbackStartPts = lastDrawnPts;
  } else if (msg.type === "stall") {
    stalled = true;
    audioBufferAhead = 0;
  } else if (msg.type === "audio_suspended") {
    audioAnchorPts = null;
    stalled = false;
    if (!fallbackStartWall && videoQueue.length > 0) {
      fallbackStartWall = nowSec();
      fallbackStartPts = lastDrawnPts || (videoQueue[0].timestamp / 1e6);
    }
  } else if (msg.type === "clock") {
    stalled = false;
    audioAnchorPts = msg.audioPts;
    audioAnchorWall = nowSec();
    fallbackStartPts = msg.audioPts;
    fallbackStartWall = audioAnchorWall;
    if (typeof msg.bufferAhead === "number") {
      audioBufferAhead = msg.bufferAhead;
    }
  } else if (msg.type === "stop") {
    resetState();
  }
};
