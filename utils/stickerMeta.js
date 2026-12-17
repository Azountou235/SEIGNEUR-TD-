'use strict';
/**
 * utils/stickerMeta.js
 * --------------------
 * En-tête EXIF d'un sticker WebP : nom du pack, auteur, identifiant du pack, emojis — et, pour un
 * sticker sonore, l'empreinte du son (« sound-sha256 »). WhatsApp lit ce bloc JSON dans le WebP.
 */
const webp = require('node-webpmux');
const crypto = require('crypto');
const config = require('../config/config');
const settingsStore = require('./settingsStore');

// En-tête TIFF/EXIF attendu par WhatsApp, suivi du JSON du pack.
const EXIF_HEADER = Buffer.from([
  0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
]);

const SETTING = 'stickerPack';

function createStickerPackId() {
  return crypto.randomBytes(16).toString('hex');
}

/** Nom de pack et auteur par défaut (réglage de la session, sinon ceux du bot). */
function getDefaultPack() {
  const saved = settingsStore.get(SETTING, {}) || {};
  return {
    packname: saved.packname || config.botName || 'TOUMAÏ-MD',
    author: saved.author || config.ownerName || 'TOUMAÏ',
  };
}

function setDefaultPack(packname, author) {
  settingsStore.set(SETTING, { packname, author });
}

function resetDefaultPack() {
  settingsStore.set(SETTING, {});
}

/** Écrit (ou remplace) l'EXIF d'un sticker WebP. `extra` ajoute des clés JSON (ex. « sound-sha256 »). */
async function addStickerPackMetadata(stickerBuffer, {
  packname, author, packId = createStickerPackId(), emojis = [''], extra = null,
} = {}) {
  if (!Buffer.isBuffer(stickerBuffer) || stickerBuffer.length === 0) {
    throw new TypeError('Le buffer du sticker est vide.');
  }
  const defaults = getDefaultPack();
  const metadata = {
    'sticker-pack-id': packId,
    'sticker-pack-name': String(packname ?? defaults.packname),
    'sticker-pack-publisher': String(author ?? defaults.author),
    emojis,
    ...(extra && typeof extra === 'object' ? extra : {}),
  };
  const json = Buffer.from(JSON.stringify(metadata), 'utf8');
  const exif = Buffer.concat([EXIF_HEADER, json]);
  exif.writeUIntLE(json.length, 14, 4);
  const image = new webp.Image();
  await image.load(stickerBuffer);
  image.exif = exif;
  return image.save(null);
}

module.exports = { addStickerPackMetadata, createStickerPackId, getDefaultPack, setDefaultPack, resetDefaultPack };
