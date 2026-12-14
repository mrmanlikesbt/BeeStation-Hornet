// Captures the mic, cuts it into short chunks and POSTs each chunk as a 16 kHz mono WAV
// while the player is speaking. The game queues the chunks back to back on listeners'
// clients, so people hear you a chunk or so behind rather than after you finish talking.

const TARGET_RATE = 16000;
const CHUNK_MS = 400;
const SAMPLES_PER_CHUNK = (TARGET_RATE * CHUNK_MS) / 1000;
// Keep sending this many chunks after the level drops, so word endings aren't clipped
const HANGOVER_CHUNKS = 2;

const token = new URLSearchParams(location.search).get('token');
const $ = (id) => document.getElementById(id);

// Restore the player's slider settings from their last visit
for (const id of ['gain', 'threshold']) {
  const saved = localStorage.getItem(`voip-${id}`);
  if (saved !== null) $(id).value = saved;
}

let muted = false;
let threshold = Number($('threshold').value);
let gain = Number($('gain').value);
let pending = new Float32Array(SAMPLES_PER_CHUNK);
let pendingLength = 0;
let hangover = 0;
// Fractional read position for resampling, carried across audio callbacks. Between
// callbacks it is in [-1, 0): between the last buffer's final sample and the next's first.
let resamplePos = 0;
// Final sample of the previous buffer, for interpolating across that boundary
let lastInput = 0;
let chunksSent = 0;
let lastRecordedAt = 0;

function updateThresholdMark() {
  $('threshold-mark').style.left = `${(threshold / 0.2) * 100}%`;
}
updateThresholdMark();
$('threshold').oninput = (e) => {
  threshold = Number(e.target.value);
  localStorage.setItem('voip-threshold', e.target.value);
  updateThresholdMark();
};

function updateGain() {
  $('gain-value').textContent = `${Math.round(gain * 100)}%`;
  if (gainNode) gainNode.gain.value = gain;
}
$('gain').oninput = (e) => {
  gain = Number(e.target.value);
  localStorage.setItem('voip-gain', e.target.value);
  updateGain();
};

$('mute').onclick = () => {
  muted = !muted;
  $('mute').textContent = muted ? 'Unmute' : 'Mute';
  $('mute').classList.toggle('on', muted);
};

if (!token) {
  $('status').textContent =
    'No token in the URL. Use "Connect to Voice Chat" in game.';
  $('start').disabled = true;
}

// Audio nodes are kept at module level: Chrome will garbage collect a ScriptProcessorNode
// that only a local variable points to, and onaudioprocess silently stops firing.
let ctx, source, gainNode, processor, analyser;
updateGain();

const meterSamples = new Float32Array(1024);
// Displayed level: jumps up instantly, falls back gently, like a VU meter
let meterLevel = 0;

function drawMeter() {
  analyser.getFloatTimeDomainData(meterSamples);
  let sum = 0;
  for (const s of meterSamples) sum += s * s;
  const rms = Math.sqrt(sum / meterSamples.length);
  meterLevel = Math.max(rms, meterLevel * 0.92);
  const bar = $('level');
  bar.style.transform = `scaleX(${Math.min(1, meterLevel / 0.2)})`;
  bar.classList.toggle('active', meterLevel >= threshold && !muted);
  // Only runs while the tab is visible, which is the only time anyone sees the meter.
  // Sending is driven by the audio callback above, which keeps running in the background.
  requestAnimationFrame(drawMeter);
}

$('start').onclick = async () => {
  // Create the AudioContext synchronously inside the click. Created after awaiting the
  // permission prompt, the click no longer counts and the context starts suspended.
  ctx = new AudioContext();
  if (!navigator.mediaDevices) {
    $('status').textContent =
      `Browsers only allow the mic on https:// or http://localhost. This page is on ${location.origin}.`;
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    $('status').textContent = `Microphone unavailable: ${err.message}`;
    return;
  }
  await ctx.resume();
  $('start').disabled = true;
  $('mute').disabled = false;
  const track = stream.getAudioTracks()[0];
  $('device').textContent = `Mic: ${track?.label || 'unknown'} | audio: ${ctx.state} @ ${ctx.sampleRate} Hz`;
  ctx.onstatechange = () => {
    $('device').textContent = `Mic: ${track?.label || 'unknown'} | audio: ${ctx.state} @ ${ctx.sampleRate} Hz`;
  };
  setTalking(false);

  source = ctx.createMediaStreamSource(stream);
  // ScriptProcessorNode is deprecated but needs no separate worklet file, and unlike
  // requestAnimationFrame it keeps running when the tab is in the background.
  processor = ctx.createScriptProcessor(4096, 1, 1);
  const step = ctx.sampleRate / TARGET_RATE;

  processor.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0);
    // Cheap linear-interpolation resample down to 16 kHz
    for (; resamplePos < input.length - 1; resamplePos += step) {
      const i = Math.floor(resamplePos);
      const frac = resamplePos - i;
      const before = i < 0 ? lastInput : input[i];
      pending[pendingLength++] = before * (1 - frac) + input[i + 1] * frac;
      if (pendingLength === SAMPLES_PER_CHUNK) {
        finishChunk();
      }
    }
    resamplePos -= input.length;
    lastInput = input[input.length - 1];
  };
  // Mic -> gain -> (sending, meter), so the meter and the speaking check see the boosted level
  gainNode = ctx.createGain();
  gainNode.gain.value = gain;
  source.connect(gainNode);
  gainNode.connect(processor);
  // Separate tap for the level meter, so it can redraw every frame rather than once per chunk
  analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  gainNode.connect(analyser);
  requestAnimationFrame(drawMeter);
  // Must be connected to a destination for onaudioprocess to fire. It outputs silence.
  processor.connect(ctx.destination);
};

function finishChunk() {
  const samples = pending;
  const rms = Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);
  pending = new Float32Array(SAMPLES_PER_CHUNK);
  pendingLength = 0;

  if (rms >= threshold) {
    hangover = HANGOVER_CHUNKS;
  } else if (hangover > 0) {
    hangover--;
  } else {
    setTalking(false);
    return;
  }
  if (muted) {
    setTalking(false);
    return;
  }
  setTalking(true);
  // When this chunk finished recording. The server names the file with it, so the game plays
  // chunks in recording order. Must always increase: if the audio thread stalls and then
  // catches up, two chunks can finish within the same millisecond.
  lastRecordedAt = Math.max(Date.now(), lastRecordedAt + 1);
  fetch(`chunk?token=${token}&t=${lastRecordedAt}`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: encodeWav(samples, TARGET_RATE),
  })
    .then((res) => {
      if (res.ok) {
        $('sent').textContent = `Chunks sent: ${++chunksSent}`;
      } else if (res.status === 409 || res.status === 503) {
        $('sent').textContent = `Chunks sent: ${chunksSent} (some dropped as late)`;
      } else {
        $('sent').textContent = `Voice server rejected audio (HTTP ${res.status}), check its console`;
      }
    })
    .catch(() => {
      $('sent').textContent = 'Lost connection to the voice server';
    });
}

function setTalking(talking) {
  $('status').textContent = talking ? 'Transmitting' : muted ? 'Muted' : 'Listening';
  $('status').classList.toggle('talking', talking);
}

// 16-bit PCM mono WAV
function encodeWav(samples, rate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}
