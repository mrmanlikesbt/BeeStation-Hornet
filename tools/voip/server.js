/**
 * port <port> - port to listen on - default: 8765
 *   default: 8765
 *
 * host <ip> - address to listen on. IPv4
 *   default: 0.0.0.0
 *
 * out <dir> - the directory to write chunks to
 *   default: ../../tmp/voip
 *
 * ffmpeg <dir> - ffmpeg executable
 *   default: PATH
 *
 * encoders <n> - max amount of ffmpeg procceses to run at once.
 *   default: number of CPU threads
 *
 * quality <n> - vorbis quality. -1 to 10
 *   default: 0 (~24kbps 16kHz mono)
 *
 * cert <file> key <file> - serve HTTPS. Browsers only allow the mic on https or localhost,
 *   so players connecting remotely need this (or a reverse proxy in front that does TLS, see trust-proxy).
 *
 * trust-proxy <bool> - take the sender's IP from the X-Forwarded-For header. Only use
 *   this behind a reverse proxy (nginx, Cloudflare...) that sets the
 *   header, otherwise anyone can claim any IP.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, spawnSync } = require('child_process');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
}
const port = Number(args.port || 8765);
const host = args.host || '0.0.0.0';
const trustProxy = args['trust-proxy'] === 'true';
const outDir = path.resolve(
  args.out || path.join(__dirname, '..', '..', 'tmp', 'voip'),
);
const ffmpegPath = args.ffmpeg || 'ffmpeg';
const maxEncoders = Number(args.encoders || os.availableParallelism());
const quality = String(args.quality ?? 0);
const publicDir = path.join(__dirname, 'public');
const MAX_CHUNK_BYTES = 256 * 1024;
// A chunk that waited this long for an encoder is stale: playing it would only add delay
const MAX_QUEUE_WAIT_MS = 1500;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** token -> { recordedAt, receivedAt } of that speaker's latest chunk */
const lastChunkByToken = new Map();
// Forget speakers who have been quiet for a while, so the map doesn't grow forever
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [token, last] of lastChunkByToken) {
    if (last.receivedAt < cutoff) lastChunkByToken.delete(token);
  }
}, 60 * 1000).unref();

// Fail fast with a clear message rather than on the first chunk
const ffmpegCheck = spawnSync(ffmpegPath, ['-hide_banner', '-encoders'], {
  encoding: 'utf8',
});
if (ffmpegCheck.error || !(ffmpegCheck.stdout || '').includes('libvorbis')) {
  console.error(
    ffmpegCheck.error
      ? `Could not run ffmpeg (${ffmpegPath}): ${ffmpegCheck.error.message}. Install it or pass --ffmpeg <path>.`
      : `${ffmpegPath} has no libvorbis encoder. Use a build that includes it.`,
  );
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

const staticFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/voip.js': ['voip.js', 'text/javascript; charset=utf-8'],
  '/bee.svg': ['bee.svg', 'image/svg+xml'],
  '/aldotheapache.ttf': ['aldotheapache.ttf', 'font/ttf'],
};

/// Hand holding function to keep IPs predictable between BYOND & this server
function senderIp(req) {
  let ip = req.socket.remoteAddress || '';
  if (trustProxy) {
    // Leftmost entry is the original client. Proxies append the addresses they saw.
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) ip = forwarded;
  }
  if (ip.startsWith('::ffff:')) ip = ip.slice(7); // IPv4 seen through an IPv6 socket
  if (ip === '::1') ip = '127.0.0.1';
  return IPV4.test(ip) ? ip : null;
}

let runningEncoders = 0;
const encodeQueue = [];

///Converts a WAV buffer to an Ogg Vorbis file at outPath
function encodeToOgg(wav, outPath) {
  return new Promise((resolve, reject) => {
    encodeQueue.push({ wav, outPath, resolve, reject, queuedAt: Date.now() });
    runEncoders();
  });
}

function runEncoders() {
  while (runningEncoders < maxEncoders && encodeQueue.length) {
    const job = encodeQueue.shift();
    if (Date.now() - job.queuedAt > MAX_QUEUE_WAIT_MS) {
      job.resolve(false);
      continue;
    }
    runningEncoders++;
    const ffmpeg = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'wav', '-i', 'pipe:0',
      '-c:a', 'libvorbis', '-q:a', quality,
      '-f', 'ogg', job.outPath,
    ]);
    let stderr = '';
    ffmpeg.stderr.on('data', (data) => (stderr += data));
    ffmpeg.stdin.on('error', () => {}); // Reported through the exit code instead
    ffmpeg.on('error', (err) => finish(err));
    ffmpeg.on('close', (code) =>
      finish(code === 0 ? null : new Error(`ffmpeg exited with ${code}: ${stderr.trim()}`)),
    );
    let finished = false;
    function finish(err) {
      if (finished) return;
      finished = true;
      runningEncoders--;
      err ? job.reject(err) : job.resolve(true);
      runEncoders();
    }
    ffmpeg.stdin.end(job.wav);
  }
}

// --- HTTP ---

function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && staticFiles[url.pathname]) {
    const [file, type] = staticFiles[url.pathname];
    res.writeHead(200, { 'Content-Type': type });
    fs.createReadStream(path.join(publicDir, file)).pipe(res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/chunk') {
    const token = url.searchParams.get('token') || '';
    if (!/^[a-f0-9]{32}$/.test(token)) {
      res.writeHead(400).end('bad token');
      return;
    }
    const ip = senderIp(req);
    if (!ip) {
      res.writeHead(403).end('voice chat needs an IPv4 connection');
      return;
    }
    // When the page finished recording the chunk, in ms. Names the file, so the game plays
    // each speaker's chunks in the order they were recorded rather than the order they arrived.
    const recordedAt = url.searchParams.get('t') || '';
    if (!/^\d{13}$/.test(recordedAt)) {
      res.writeHead(400).end('bad timestamp');
      return;
    }
    // Must be newer than this speaker's last chunk: rejects duplicates and replays, and drops a
    // chunk that arrives after a later one, which the game may already have played.
    const last = lastChunkByToken.get(token);
    if (last && recordedAt <= last.recordedAt) {
      res.writeHead(409).end('stale or duplicate chunk');
      return;
    }
    if (!last) {
      console.log(`Receiving audio from token ${token.slice(0, 8)}... at ${ip}`);
    }
    lastChunkByToken.set(token, { recordedAt, receivedAt: Date.now() });
    const chunks = [];
    let size = 0;
    req.on('data', (data) => {
      size += data.length;
      if (size > MAX_CHUNK_BYTES) {
        res.writeHead(413).end('too large');
        req.destroy();
        return;
      }
      chunks.push(data);
    });
    req.on('end', () =>
      handleChunk(`${token}_${ip}_${recordedAt}`, Buffer.concat(chunks), res),
    );
    return;
  }

  res.writeHead(404).end();
}

async function handleChunk(name, wav, res) {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') {
    res.writeHead(400).end('not a wav');
    return;
  }
  const partPath = path.join(outDir, `${name}.part`);
  try {
    // Recreate the folder every time in case tmp/ was cleaned out while we were running
    await fs.promises.mkdir(outDir, { recursive: true });
    // Encode to a .part file then rename, so the game never reads a half-written file
    if (!(await encodeToOgg(wav, partPath))) {
      res.writeHead(503).end('server busy, chunk dropped');
      return;
    }
    await fs.promises.rename(partPath, path.join(outDir, `${name}.ogg`));
  } catch (err) {
    console.error(`Could not write chunk ${name}: ${err.message}`);
    fs.promises.rm(partPath, { force: true }).catch(() => {});
    res.writeHead(500).end();
    return;
  }
  res.writeHead(204).end();
}

const server =
  args.cert && args.key
    ? https.createServer(
        { cert: fs.readFileSync(args.cert), key: fs.readFileSync(args.key) },
        handler,
      )
    : http.createServer(handler);

server.listen(port, host, () => {
  console.log(
    `VoIP server listening on ${args.cert ? 'https' : 'http'}://${host}:${port}${trustProxy ? ' (trusting X-Forwarded-For)' : ''}, ` +
      `encoding with ${ffmpegPath} (${maxEncoders} at once), writing chunks to ${outDir}`,
  );
});
