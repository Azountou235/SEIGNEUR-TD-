'use strict';
/**
 * utils/ytdlp.js
 * --------------
 * Téléchargement de vidéos SANS API externe, avec le programme `yt-dlp`
 * (le même que celui qui sert à des milliers de bots et d'applications).
 *
 * Le programme est téléchargé automatiquement au premier usage dans ./bin/
 * (aucune dépendance npm, aucune installation à faire), puis mis à jour tous
 * les 3 jours : les sites changent souvent, yt-dlp aussi.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const axios = require('axios');
const logger = require('./logger');

const BIN_DIR = path.join(process.cwd(), 'bin');
const REFRESH_MS = 3 * 24 * 60 * 60 * 1000; // re-télécharge yt-dlp tous les 3 jours
const MAX_FILE = '60M';                       // taille maximale d'un média

// Choisit le bon programme selon le processeur du serveur.
function releaseName() {
  if (process.platform === 'win32') return 'yt-dlp.exe';
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  return process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
}

function binaryPath() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH; // surcharge manuelle (tests)
  return path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
}

// Télécharge yt-dlp depuis les publications officielles (3 essais).
async function downloadBinary(dest) {
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${releaseName()}`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await axios.get(url, { responseType: 'stream', timeout: 120000, maxRedirects: 8 });
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(tmp);
        res.data.pipe(out);
        res.data.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
      });
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, dest);
      logger.info('[ytdlp] yt-dlp téléchargé / mis à jour.');
      return;
    } catch (e) {
      lastError = e;
      try { fs.unlinkSync(tmp); } catch (_) { /* rien */ }
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(`téléchargement de yt-dlp impossible (${lastError?.message || 'réseau'})`);
}

let preparing = null;

// S'assure que le programme existe et n'est pas trop vieux.
async function ensureBinary() {
  const bin = binaryPath();
  if (process.env.YTDLP_PATH) return bin;

  let stale = true;
  let exists = false;
  try {
    const st = fs.statSync(bin);
    exists = st.size > 1_000_000;
    stale = Date.now() - st.mtimeMs > REFRESH_MS;
  } catch (_) { /* absent */ }

  if (exists && !stale) return bin;

  if (!preparing) {
    preparing = downloadBinary(bin)
      .catch((e) => {
        // Si une ancienne version existe, on la garde plutôt que d'échouer.
        if (!exists) throw e;
        logger.warn(`[ytdlp] Mise à jour impossible, ancienne version conservée : ${e.message}`);
      })
      .finally(() => { preparing = null; });
  }
  await preparing;
  return bin;
}

function run(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ');
        const e = new Error(detail || err.message);
        e.code = err.code;
        return reject(e);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Télécharge la vidéo (ou l'audio) d'un lien.
 * Retourne { buffer, title, ext }.
 *   options.audioOnly : true pour extraire le son en mp3
 */
async function download(url, options = {}) {
  const bin = await ensureBinary();
  const base = path.join(os.tmpdir(), `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);

  const args = [
    '--no-playlist', '--no-warnings', '--no-check-certificates',
    '--max-filesize', MAX_FILE,
    '--print', '%(title)s', '--no-simulate',
    '-o', `${base}.%(ext)s`,
  ];

  // ffmpeg (déjà présent dans le bot) pour fusionner / convertir si besoin
  try {
    const ffmpegPath = require('ffmpeg-static');
    if (ffmpegPath) args.push('--ffmpeg-location', ffmpegPath);
  } catch (_) { /* optionnel */ }

  if (options.audioOnly) {
    args.push('-x', '--audio-format', 'mp3');
  } else {
    // Préfère un mp4 « tout-en-un » (≤ 720p) : pas de fusion, plus léger pour WhatsApp.
    args.push('-f', 'best[ext=mp4][height<=720]/best[ext=mp4]/best[height<=720]/best');
  }
  args.push(url);

  try {
    const { stdout } = await run(bin, args, options.timeoutMs || 180000);
    const title = stdout.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';

    const prefix = path.basename(base);
    const file = fs.readdirSync(os.tmpdir()).find((f) => f.startsWith(prefix) && !f.endsWith('.part'));
    if (!file) throw new Error('fichier non produit');
    const full = path.join(os.tmpdir(), file);
    const buffer = fs.readFileSync(full);
    try { fs.unlinkSync(full); } catch (_) { /* rien */ }
    return { buffer, title, ext: path.extname(file).slice(1) };
  } finally {
    // nettoyage des restes éventuels
    try {
      const prefix = path.basename(base);
      for (const f of fs.readdirSync(os.tmpdir())) {
        if (f.startsWith(prefix)) { try { fs.unlinkSync(path.join(os.tmpdir(), f)); } catch (_) { /* rien */ } }
      }
    } catch (_) { /* rien */ }
  }
}

// Traduit les erreurs de yt-dlp en message clair pour l'utilisateur.
function friendlyError(e) {
  const m = String(e?.message || e);
  if (/ENOENT|EACCES|spawn/i.test(m)) return "le programme de téléchargement n'a pas pu être lancé sur ce serveur.";
  if (/login|log in|private|cookies|age|sign in|confirm you/i.test(m)) return 'vidéo privée, réservée aux connectés, ou bloquée pour ce serveur.';
  if (/unsupported url/i.test(m)) return "ce lien n'est pas pris en charge.";
  if (/max-filesize|larger than/i.test(m)) return 'la vidéo est trop lourde (max 60 Mo).';
  if (/unable to extract|cannot parse|no video formats/i.test(m)) return "la plateforme a changé son fonctionnement ; réessaie plus tard (le programme se met à jour tous les 3 jours).";
  if (/timed out|timeout/i.test(m)) return 'le téléchargement a pris trop de temps.';
  return m.slice(0, 200);
}

module.exports = { download, ensureBinary, friendlyError };
