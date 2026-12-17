/**
 * utils/toSticker.js
 * ------------------
 * Image, GIF ou courte vidéo → sticker WebP avec nom de pack et auteur (utilisé par .saudio).
 * Utilise le `sharp` du projet (binaires précompilés) puis `node-webpmux` pour l'EXIF du pack.
 * `wa-sticker-formatter` n'est gardé qu'en dernier recours. Les vidéos passent par ffmpeg :
 * 6 secondes maximum, 12 images par seconde, 512 × 512 — le format attendu par WhatsApp.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { getDefaultPack, addStickerPackMetadata } = require('./stickerMeta');

const SIZE = 512;
const MAX_VIDEO_SECONDS = 6;
const VIDEO_FPS = 12;
const QUALITY = 70;

/** Le fichier est-il une vidéo (mp4/mov/webm) ? */
function looksLikeVideo(buffer) {
  if (!buffer || buffer.length < 12) return false;
  const head = buffer.subarray(0, 16).toString('latin1');
  return head.includes('ftyp') || head.includes('matroska') || head.startsWith('\x1aE\xdf\xa3');
}

/** Le fichier est-il un GIF animé ? */
function looksLikeGif(buffer) {
  return !!buffer && buffer.length > 6 && buffer.subarray(0, 4).toString('latin1') === 'GIF8';
}

/** sharp, chargé à la demande (et jamais fatal s'il manque). */
function sharpLib() {
  try {
    // eslint-disable-next-line global-require
    return require('sharp');
  } catch (_) {
    return null;
  }
}

/** Image ou GIF → WebP (512 px, fond transparent). */
async function imageToWebp(buffer, animated) {
  const sharp = sharpLib();
  if (!sharp) throw new Error('sharp indisponible');
  const pipeline = sharp(buffer, { animated: !!animated });
  const resize = animated
    ? { width: SIZE, height: SIZE, fit: 'inside' }
    : { width: SIZE, height: SIZE, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } };
  const metadata = await pipeline.metadata();
  const needsRotate = metadata?.orientation && metadata.orientation > 1;
  const base = needsRotate ? pipeline.rotate() : pipeline;
  const webp = await base
    .resize(resize)
    .webp({ quality: QUALITY, effort: 4, loop: animated ? 0 : undefined })
    .toBuffer();
  if (!webp?.length) throw new Error('conversion WebP vide');
  return webp;
}

/** Vidéo → WebP animé, via ffmpeg (fichiers temporaires).
 *
 * `maxSeconds` borne la durée de l'animation (par défaut 6 s). Utilisé par
 * `.saudio` pour que l'animation couvre **exactement** la même fenêtre que
 * la piste audio — sinon le sticker boucle sur une durée différente de celle
 * du son et l'audio/video se désynchronisent.
 */
async function videoToWebp(buffer, { maxSeconds } = {}) {
  const { runFfmpeg } = require('./ffmpeg');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toumai-sticker-'));
  const input = path.join(dir, 'in.mp4');
  const output = path.join(dir, 'out.webp');
  try {
    fs.writeFileSync(input, buffer);
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-t', String(Math.max(1, Math.min(maxSeconds || MAX_VIDEO_SECONDS, MAX_VIDEO_SECONDS))),
      '-vf', `fps=${VIDEO_FPS},scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease,pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
      '-vcodec', 'libwebp', '-lossless', '0', '-q:v', String(QUALITY),
      '-loop', '0', '-an', '-vsync', '0',
      output,
    ], { timeout: 60000 });
    const webp = fs.readFileSync(output);
    if (!webp.length) throw new Error('conversion vidéo vide');
    return webp;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      // déjà nettoyé
    }
  }
}

/** Dernier recours : wa-sticker-formatter (si son installation est saine). */
async function legacyMakeSticker(buffer, pack) {
  const { Sticker, StickerTypes } = require('wa-sticker-formatter');
  const sticker = new Sticker(buffer, {
    pack: pack.packname,
    author: pack.author,
    type: StickerTypes.FULL,
    quality: 60,
  });
  return sticker.toBuffer();
}

/** Pack effectivement utilisé pour ce sticker. */
function packLabel({ packname, author } = {}) {
  const defaults = getDefaultPack();
  return {
    packname: String(packname || defaults.packname || 'TOUMAÏ-MD'),
    author: String(author || defaults.author || 'TOUMAÏ'),
  };
}

/**
 * @param {Buffer} buffer image, GIF ou vidéo
 * @param {{packname?: string, author?: string}} pack
 * @returns {Promise<Buffer>} sticker WebP
 */
async function makeSticker(buffer, pack = {}, { maxSeconds } = {}) {
  if (!buffer?.length) throw new Error('média vide');
  const label = packLabel(pack);

  let webp = null;
  const errors = [];
  try {
    if (looksLikeVideo(buffer)) webp = await videoToWebp(buffer, { maxSeconds });
    else webp = await imageToWebp(buffer, looksLikeGif(buffer));
  } catch (error) {
    errors.push(error.message);
  }

  if (!webp) {
    try {
      return await legacyMakeSticker(buffer, label);
    } catch (error) {
      errors.push(error.message);
      const reason = /sharp/i.test(errors.join(' '))
        ? "installation de sharp incomplète (npm install --platform=linux --arch=x64 sharp)"
        : errors.filter(Boolean).join(' · ');
      throw new Error(`conversion impossible : ${reason}`);
    }
  }

  // L'en-tête EXIF (nom du pack + auteur) est obligatoire pour que WhatsApp
  // affiche le pack ; .spack utilise la même fonction pour un renommage.
  try {
    return await addStickerPackMetadata(webp, label);
  } catch (error) {
    throw new Error(`sticker créé mais en-tête du pack refusé : ${error.message}`);
  }
}

module.exports = { makeSticker, packLabel, looksLikeVideo, looksLikeGif, _test: { imageToWebp, videoToWebp } };
