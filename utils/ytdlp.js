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

// Numéro de version affiché dans les messages d'erreur : permet de vérifier que la bonne version est active.
const VERSION = 'v4-cookies';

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

// Lien direct tel quel ; sinon recherche YouTube (premier résultat).
function target(query) {
  const q = String(query || '').trim();
  return /^https?:\/\//i.test(q) ? q : `ytsearch1:${q}`;
}

/**
 * Télécharge la vidéo (ou l'audio) d'un lien ou d'une recherche YouTube.
 * Retourne { buffer, title, author, ext, files: [{ buffer, ext }] }.
 *   options.audioOnly    : true pour extraire le son en mp3
 *   options.multi        : true pour garder tous les éléments d'une publication (Instagram…)
 *   options.maxFilesize  : taille maximale, ex. '100M' (défaut 60M)
 *   options.timeoutMs    : délai maximal (défaut 3 min)
 */
async function download(url, options = {}) {
  const bin = await ensureBinary();
  const base = path.join(os.tmpdir(), `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);

  const args = [
    '--no-warnings', '--no-check-certificates',
    '--max-filesize', options.maxFilesize || MAX_FILE,
    '--print', '%(title)s\t%(uploader)s', '--no-simulate',
    '-o', `${base}_%(autonumber)s.%(ext)s`,
  ];
  if (options.multi) args.push('--playlist-end', '10');
  else args.push('--no-playlist');

  // ffmpeg (déjà présent dans le bot) pour fusionner / convertir si besoin
  try {
    const ffmpegPath = require('ffmpeg-static');
    if (ffmpegPath) args.push('--ffmpeg-location', ffmpegPath);
  } catch (_) { /* optionnel */ }

  if (options.audioOnly) {
    args.push('-x', '--audio-format', 'mp3');
  } else if (!options.multi) {
    // Préfère un mp4 « tout-en-un » (≤ 720p) : pas de fusion, plus léger pour WhatsApp.
    args.push('-f', 'best[ext=mp4][height<=720]/best[ext=mp4]/best[height<=720]/best');
  }
  // 🍪 Cookies (optionnel) : si un fichier cookies.txt existe à la racine du bot, il est utilisé.
  // Nécessaire pour Instagram, et souvent pour YouTube depuis un serveur.
  const cookies = process.env.YTDLP_COOKIES || path.join(process.cwd(), 'cookies.txt');
  if (fs.existsSync(cookies)) args.push('--cookies', cookies);

  // YouTube a besoin d'un moteur JavaScript pour décoder ses liens : on utilise Node (déjà présent).
  const isYoutube = /^ytsearch|youtube\.com|youtu\.be/i.test(url);
  const youtubeArgs = isYoutube ? ['--js-runtimes', `node:${process.execPath}`] : [];

  const prefix = path.basename(base);
  const cleanup = () => {
    try {
      for (const f of fs.readdirSync(os.tmpdir())) {
        if (f.startsWith(prefix)) { try { fs.unlinkSync(path.join(os.tmpdir(), f)); } catch (_) { /* rien */ } }
      }
    } catch (_) { /* rien */ }
  };

  try {
    let result;
    try {
      result = await run(bin, [...args, ...youtubeArgs, url], options.timeoutMs || 180000);
    } catch (e) {
      // Version de yt-dlp qui ne connaît pas l'option : on réessaie sans elle.
      if (youtubeArgs.length && /no such option|unrecognized arguments/i.test(e.message)) {
        result = await run(bin, [...args, url], options.timeoutMs || 180000);
      } else {
        throw e;
      }
    }
    const { stdout } = result;
    const firstLine = stdout.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
    const [title = '', authorRaw = ''] = firstLine.split('\t');
    const author = authorRaw && authorRaw !== 'NA' ? authorRaw : '';

    const names = fs.readdirSync(os.tmpdir())
      .filter((f) => f.startsWith(prefix) && !f.endsWith('.part'))
      .sort();
    if (!names.length) throw new Error('fichier non produit');

    const files = names.map((f) => ({
      buffer: fs.readFileSync(path.join(os.tmpdir(), f)),
      ext: path.extname(f).slice(1).toLowerCase(),
    }));
    return { buffer: files[0].buffer, ext: files[0].ext, title, author, files };
  } finally {
    cleanup();
  }
}

// Traduit les erreurs de yt-dlp en message clair, avec le détail technique en dessous.
function friendlyError(e) {
  const m = String(e?.message || e);
  let text;
  if (/ENOENT|EACCES|spawn/i.test(m)) text = "le programme de téléchargement n'a pas pu être lancé sur ce serveur.";
  else if (/sign in to confirm|not a bot/i.test(m)) text = "YouTube bloque ce serveur (« confirme que tu n'es pas un robot »). Il faut ajouter un fichier cookies.txt.";
  else if (/login|log in|private|cookies|rate-limit|age|sign in/i.test(m)) text = 'contenu privé, ou connexion requise (ajoute un fichier cookies.txt pour Instagram).';
  else if (/unsupported url/i.test(m)) text = "ce lien n'est pas pris en charge.";
  else if (/max-filesize|larger than/i.test(m)) text = 'la vidéo est trop lourde.';
  else if (/unable to extract|cannot parse|no video formats/i.test(m)) text = "la plateforme a changé son fonctionnement ; réessaie plus tard (le programme se met à jour tous les 3 jours).";
  else if (/timed out|timeout/i.test(m)) text = 'le téléchargement a pris trop de temps.';
  else text = 'erreur inattendue.';
  return `${text}\n🔎 ${m.replace(/\s+/g, ' ').slice(0, 220)}\n🧩 ytdlp ${VERSION}`;
}

module.exports = { download, ensureBinary, friendlyError, target };
