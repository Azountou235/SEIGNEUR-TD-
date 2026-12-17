// utils/voiceStatusVideo.js — audio -> vidéo qui a EXACTEMENT l'apparence d'un
// vocal de statut WhatsApp (fond sombre, carte arrondie, photo de profil + micro,
// forme d'onde en points/barres, durée à droite). La durée n'est jamais coupée :
// elle est mesurée sur l'audio décodé (plus de repli à 60 s).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { ensureFfmpeg } = require('./ffmpeg');

const execFileAsync = promisify(execFile);

// PNG embarqués (pas de fichier d'assets à ajouter).
const ASSETS = {
  card: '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',
  mask: 'iVBORw0KGgoAAAANSUhEUgAAAD4AAAA+CAAAAABWqveYAAAB9klEQVR42qWXT0tbQRTFz9x5JptAF6HLIoIgFANdhIIbFzW470LIQhT8SAp+jX4BKbgRrEEqTwquRFyWKAV3b+49XVgb80w0mXt278/vzb135s2cG1BXiEpg8XO3s9h+L7Dfw5ty8OPm6UHt5fq1KPDp65fOu7Hbf8rv334C0V58YEwRaOwek6QmVSNJU01Kkse7DSC+AoeIYq8kWSXjmCxVJMu9AjFMowXYOCNT4kSlRJ5tADIt8OY+WSmnSityvzk5gQIrp9RXYJJU5ekKikn05h0rvqmKd5sv+QJ9ZeIMStR+nS/QfzPwZwnU+IjezDSpyt7z+gmW721mmlS7Xx7NX4jN89nyHuV/3vy/fiIOZqn5eP0PnsKPWJ+XJiuu/+Nl4WK+0B/Dv1iQxznbmZ8mE3dQACE0ruap+qj6V40QUGA7Z3AycRsFBCeWh9sJBOiYMUtmHQi2giJLGrYg6CHk4QE9hA+/WszjGR4+ylrLcke31pp0QWSK6MoqHFqVpdzKAQFL0vbg7aDiCN4CPblD4MPNQ5sMPfM+9OLXHvxaLj25X8rAs2wG3h/2tkTm3BnKW8FRbu2IIzi3SudGLYLD3M3qEOI9pJxHpPeA9toDpznxWiOnMfPaQq8p9VpiryH3tgPeZsTbCnkbsYw20NmEBl8L/BdjleS5lN7xCwAAAABJRU5ErkJggg==',
  mic: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAeCAYAAAAl+Z4RAAAB0klEQVR42t2UPWgVURCFz+xuDP4ESVKoqEG0CqSxEawtxD7YW1nYB8HGgIWdlUV6iSlsLG0sLLQXq6AEgsE00Up44SX72ZyVYXP3RcHKgWXvnTnzw50zI/UEiHSeAc6WbEXpAMAssAZsA1+BDWBhYhAggAqYBt5zVL4Ac8ZFKUDj/1077AOtv5F1KxkrSU2hmCVJraRKUpeptm6pD64KAQ4G9JVtxwaY9NLxJwH+Sv6XAECVWsoksnbtB+rfPIiIVtIocYMB5w4/6ldwC1i17rPb1aZAh9ZtGf8QWM40XjVV54HTwGZhFvaAi8CU7+v5Ed85y/WI+CnpjqQ3kvYljSV9kHQ7InYkXTX2ba7gjAfmZW/ArgDXeronruByfwqf2nDD9+nkdML/BWAMvPK9znvgFPAR+AHcLIz7ot/mG3DBPpUSDwScBz65ktfAA+A+sG7dLrCYfXKGKr3HY4M7+Q48A84VnQcWagBb/pp+ouJGiggMqCLioAvocy0Js7Y8THaofZ6yvfI5JNX9hXqkAhOnC3ho/XhoujoOhMuflXRP0knbZ2x/lPbli4jY6Xz6ZFrheFnLPk2aNknakHQpVdCkzBj33LpW/0JiqAsTpM2t/AWYbQY7vGnC1gAAAABJRU5ErkJggg==',
  avatar: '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',
};

const BG = '0x243640';          // fond du statut
const BAR_DIM = '0x7F909B';     // barres pas encore lues
const BAR_ON = 'white';         // barres déjà lues
const FONT_CANDIDATES = [
  path.join(__dirname, '../assets/fonts/Poppins-Medium.ttf'),
  path.join(__dirname, '../assets/fonts/Poppins-Bold.ttf'),
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
];

const escPath = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');

function formatDuration(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// Décode tout l'audio en PCM 8 kHz mono : durée EXACTE + niveaux de la forme d'onde.
async function decodePcm(ffmpeg, inputPath) {
  const { stdout } = await execFileAsync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-i', inputPath,
    '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-',
  ], { encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024, timeout: 30 * 60 * 1000 });
  const samples = Math.floor(stdout.length / 2);
  return { pcm: stdout, samples, duration: samples / 8000 };
}

function waveformLevels(pcm, samples, bars) {
  const levels = [];
  const per = Math.max(1, Math.floor(samples / bars));
  for (let b = 0; b < bars; b++) {
    let sum = 0; let n = 0;
    for (let i = b * per; i < Math.min(samples, (b + 1) * per); i += 4) {
      const v = pcm.readInt16LE(i * 2) / 32768;
      sum += v * v; n++;
    }
    levels.push(n ? Math.sqrt(sum / n) : 0);
  }
  const sorted = [...levels].sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.95)] || Math.max(...levels) || 1;
  return levels.map((l) => Math.min(1, Math.pow(l / ref, 0.7)));
}

// Photo de profil : assets/status/avatar.jpg (si tu en mets une) > photo WhatsApp > silhouette.
async function loadAvatar(sock, tempDir) {
  const out = path.join(tempDir, 'avatar.png');
  try {
    const custom = ['avatar.jpg', 'avatar.png'].map((f) => path.join(__dirname, '../assets/status', f)).find((f) => fs.existsSync(f));
    if (custom) { fs.copyFileSync(custom, out); return out; }
    const jid = String(sock?.user?.id || '').replace(/:\d+@/, '@');
    const url = await sock?.profilePictureUrl?.(jid, 'image');
    if (url) {
      const res = await fetch(url);
      if (res.ok) { fs.writeFileSync(out, Buffer.from(await res.arrayBuffer())); return out; }
    }
  } catch { /* silhouette */ }
  fs.writeFileSync(out, Buffer.from(ASSETS.avatar, 'base64'));
  return out;
}

async function voiceStatusVideo(sock, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Aucune donnée audio téléchargée.');
  const ffmpeg = await ensureFfmpeg({ filter: 'drawtext' });
  const font = FONT_CANDIDATES.find((f) => fs.existsSync(f));
  if (!font) throw new Error('Police introuvable : installe fonts-dejavu-core (apt) ou ajoute assets/fonts/Poppins-Medium.ttf');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voicestatus-'));
  try {
    const input = path.join(dir, 'audio');
    const output = path.join(dir, 'status.mp4');
    fs.writeFileSync(input, buffer);
    for (const k of ['card', 'mask', 'mic']) fs.writeFileSync(path.join(dir, `${k}.png`), Buffer.from(ASSETS[k], 'base64'));
    const avatar = await loadAvatar(sock, dir);

    const { pcm, samples, duration } = await decodePcm(ffmpeg, input);
    if (!samples) throw new Error('Audio illisible (0 seconde décodée).');
    const D = Math.max(1, duration);
    const Dstr = D.toFixed(3);

    // Géométrie (720x1280) calquée sur la capture : carte 625x88 au centre.
    const CX = 47; const CY = 596; const MID = CY + 44;
    const X0 = CX + 98; const BARW = 3; const PITCH = 5.2;
    const N = Math.floor(454 / PITCH);
    const levels = waveformLevels(pcm, samples, N);

    const boxes = [];
    levels.forEach((lv, i) => {
      const h = 3 + Math.round(lv * 14);
      const x = Math.round(X0 + i * PITCH);
      const y = MID - Math.round(h / 2);
      boxes.push(`drawbox=x=${x}:y=${y}:w=${BARW}:h=${h}:color=${BAR_DIM}:t=fill`);
    });
    levels.forEach((lv, i) => {
      const h = 3 + Math.round(lv * 14);
      const x = Math.round(X0 + i * PITCH);
      const y = MID - Math.round(h / 2);
      const at = ((i / N) * D).toFixed(2);
      boxes.push(`drawbox=x=${x}:y=${y}:w=${BARW}:h=${h}:color=${BAR_ON}:t=fill:enable='gte(t,${at})'`);
    });

    const timeFile = path.join(dir, 'time.txt');
    fs.writeFileSync(timeFile, formatDuration(D), 'utf8');
    const time = `drawtext=fontfile=${escPath(font)}:textfile=${escPath(timeFile)}:fontsize=19:fontcolor=white`
      + `:x=${CX + 600}-text_w:y=${MID}-text_h/2`;

    const graph = [
      `color=c=${BG}:s=720x1280:r=10[bg]`,
      '[1:v]format=rgba[card]',
      '[2:v]scale=62:62:force_original_aspect_ratio=increase,crop=62:62,format=rgba[av0]',
      '[3:v]scale=62:62,format=gray[mask]',
      '[av0][mask]alphamerge[av]',
      '[4:v]format=rgba[mic]',
      `[bg][card]overlay=${CX}:${CY}[c1]`,
      `[c1][av]overlay=${CX + 12}:${CY + 12}[c2]`,
      `[c2][mic]overlay=${CX + 64}:${CY + 46}[c3]`,
      `[c3]${boxes.join(',')},${time},format=yuv420p[v]`,
    ].join(';');

    // Fichier gardé sous ~14 Mo même pour 30 min+ : le débit audio s'adapte à la durée
    // (la vidéo est quasi fixe donc très légère). Aucune limite de durée.
    const audioKbps = Math.max(24, Math.min(96, Math.floor(((14 * 1024 * 1024 * 8) / D - 40000) / 1000)));
    const loop = (f) => ['-loop', '1', '-framerate', '10', '-i', f];
    await execFileAsync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      ...loop(path.join(dir, 'card.png')),
      ...loop(avatar),
      ...loop(path.join(dir, 'mask.png')),
      ...loop(path.join(dir, 'mic.png')),
      '-filter_complex', graph,
      '-map', '[v]', '-map', '0:a:0',
      '-t', Dstr,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-crf', '32', '-g', '100', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', `${audioKbps}k`, '-ar', '48000', '-ac', audioKbps < 64 ? '1' : '2',
      '-movflags', '+faststart', output,
    ], { timeout: Math.ceil(D * 1500) + 120000, maxBuffer: 16 * 1024 * 1024 });

    const video = fs.readFileSync(output);
    if (!video.length) throw new Error('La conversion a produit un fichier vide.');
    console.log(`[voiceStatusVideo] durée ${formatDuration(D)} (${Dstr}s), ${(video.length / 1048576).toFixed(1)} Mo`);
    return video;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { voiceStatusVideo, formatDuration };
