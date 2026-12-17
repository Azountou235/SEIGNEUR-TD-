'use strict';
/**
 * utils/soundSticker.js
 * ---------------------
 * Sticker AVEC SON (« sound sticker », WhatsApp fin novembre 2026) : un sticker animé ou statique
 * auquel est attachée une piste audio, que le destinataire écoute en touchant le haut-parleur.
 * Utilisé par la commande .saudio. Repris du bot de référence (recette d'envoi #2932).
 *
 * ENVOI : le sticker sonore n'est PAS un `stickerMessage` top-level avec un champ audio dedans.
 * À l'encode, on RETIRE le `stickerMessage` top-level et on écrit à sa place :
 *
 *     134 { 1 { 26: StickerMessage (champs connus + champ 24 = 0 + champ 26 = AudioMessage) } }
 *
 * + le WebP du sticker porte dans son EXIF JSON la clé « sound-sha256 » = base64 du SHA-256 des
 * octets NON chiffrés de l'audio.
 *
 * L'audio doit être de l'Ogg/Opus mono 48 kHz de 10 secondes maximum (5 s quand il vient d'une
 * vidéo), et le tout reste sous le mégaoctet.
 *
 * Le patch d'encodage n'est posé qu'AU PREMIER ENVOI (jamais au démarrage) : le décodage des
 * messages reçus n'est pas touché.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const logger = require('./logger');
const { ensureFfmpeg, runFfmpeg } = require('./ffmpeg');
const { addStickerPackMetadata } = require('./stickerMeta');

// StickerMessage.audioMessage : champ 26, oneof `audio`, longueur délimitée.
const AUDIO_FIELD = 26;
const AUDIO_WIRE_KEY = (AUDIO_FIELD << 3) | 2; // 210

// Écriture d'un sticker sonore (recette #2932, voir patchStickerAudioProto) :
//   Message.134 { 1 { 26: StickerMessage(+24, +26) } }
const TOP_FIELD = 134;                       // champ top-level d'un sound sticker
const FIELD24_WIRE_KEY = 24 << 3;            // 192 (varint)
const STICKER_WIRE_KEY = (26 << 3) | 2;      // 210 — le sticker DANS le wrapper
const FUTUREPROOF_WIRE_KEY = (1 << 3) | 2;   // 10  — Message.message du wrapper
const TOP_WIRE_KEY = (TOP_FIELD << 3) | 2;   // 1074 — champ 134 top-level

const MAX_AUDIO_SECONDS = 10;   // limite WhatsApp (5 s pour l'audio d'origine d'une vidéo)
const MAX_AUDIO_BYTES = 1024 * 1024;
const OPUS_BITRATE = '32k';

/** Le paquet WhatsApp, chargé à la demande. */
function wa() {
  // eslint-disable-next-line global-require
  return require('@whiskeysockets/baileys');
}

/** Le `proto` du paquet WhatsApp utilisé par le bot. */
function waProtos() {
  const proto = wa()?.proto;
  return proto?.Message ? [proto] : [];
}

/**
 * Ajoute `StickerMessage.audioMessage` à l'encodeur protobuf de **chaque**
 * paquet WhatsApp (voir `waProtos`).
 *
 * ⚠️ Format d'envoi d'un sticker sonore (#2932, recette validée en production
 * par l'auteur de l'issue) : le sticker N'EST PAS envoyé comme un
 * `stickerMessage` top-level avec un champ 26 dedans. À l'encode, il faut
 * **retirer le `stickerMessage` top-level** et écrire à la place :
 *
 *     134 { 1 { 26: <StickerMessage + champ 24 = 0 + champ 26 = AudioMessage> } }
 *
 * (134 = champ top-level de Message, 1 = `message` du wrapper
 * FutureProof-like, 26 = le sticker lui-même). Le champ 24 vaut 0, le champ
 * 25 (emoji) est facultatif. La première version de notre patch écrivait le
 * champ 26 dans le sticker top-level : WhatsApp affichait le sticker mais
 * **sans aucun son**.
 *
 * Idempotent : un second appel ne ré-emballe rien.
 *
 * @returns {boolean} vrai si le patch est en place sur au moins un paquet
 */
function patchStickerAudioProto() {
  let patched = 0;
  for (const proto of waProtos()) {
    const Message = proto?.Message;
    const StickerMessage = Message?.StickerMessage;
    if (!Message || typeof Message.encode !== 'function') continue;
    if (!StickerMessage || typeof StickerMessage.encode !== 'function') continue;
    if (StickerMessage.__soundStickerPatched) {
      patched += 1;
      continue;
    }

    const originalEncode = StickerMessage.encode;
    // Écrit les champs connus du sticker, puis le champ 24 (= 0) et le
    // champ 26 (l'audio). Quand `message.audioMessage` est absent, l'encodeur
    // original est utilisé tel quel (comportement inchangé pour les stickers
    // normaux).
    StickerMessage.encode = function encodeStickerWithAudio(message, writer) {
      if (!message || message.audioMessage == null) return originalEncode.call(this, message, writer);
      const audioBytes = proto.Message.AudioMessage.encode(message.audioMessage).finish();
      // Sans writer fourni, l'encodeur généré en crée un : on récupère le sien
      // pour ne pas dépendre de protobufjs directement.
      const out = writer || originalEncode.call(this, message);
      if (writer) originalEncode.call(this, message, writer);
      out.uint32(FIELD24_WIRE_KEY).uint32(0); // champ 24 = 0 (observé sur tous les échantillons)
      out.uint32(AUDIO_WIRE_KEY).bytes(audioBytes); // champ 26 = AudioMessage
      return out;
    };
    StickerMessage.__soundStickerPatched = true;

    // Wrapper de `Message.encode` : un sticker sonore part sous la forme 134.
    if (!Message.__soundStickerPatched) {
      const originalMessageEncode = Message.encode;
      // Petites sérialisations à la main : évite de dépendre du Writer de
      // protobufjs (non accessible proprement depuis l'extérieur).
      const varintBytes = (value) => {
        const out = [];
        let n = value;
        while (n >= 128) {
          out.push((n & 0x7f) | 0x80);
          n >>>= 7;
        }
        out.push(n);
        return Buffer.from(out);
      };
      const delimited = (key, payload) => Buffer.concat([varintBytes(key), varintBytes(payload.length), payload]);

      Message.encode = function encodeMessageWithSoundSticker(message, writer) {
        const sticker = message?.stickerMessage;
        if (!sticker || sticker.audioMessage == null) return originalMessageEncode.call(this, message, writer);

        // 1. les octets du sticker : champs connus + champ 24 = 0 + champ 26
        //    (l'audio) — via le wrapper ci-dessus.
        const stickerBytes = StickerMessage.encode(sticker).finish();
        // 2. le payload du champ 134 : 1 { 26: sticker }
        const payload = delimited(FUTUREPROOF_WIRE_KEY, delimited(STICKER_WIRE_KEY, stickerBytes));
        // 3. le message sans le sticker top-level + le champ 134
        const { stickerMessage: _dropped, ...rest } = message;
        const out = writer || originalMessageEncode.call(this, rest);
        if (writer) originalMessageEncode.call(this, rest, writer);
        out.uint32(TOP_WIRE_KEY).bytes(payload); // champ 134
        return out;
      };
      Message.__soundStickerPatched = true;
    }
    patched += 1;
  }
  if (patched) logger.info(`[soundsticker] encodeur protobuf étendu (envoi #2932 : wrapper champ 134 + StickerMessage.audioMessage)`);
  return patched > 0;
}

// Téléchargement des médias : passe-plat sur la bibliothèque, doublable en test
// (le module WhatsApp est figé, on ne peut pas remplacer sa fonction).
let downloader = null;

function setDownloader(fn) {
  downloader = typeof fn === 'function' ? fn : null;
}

/** @returns {Promise<Buffer>} le média d'un nœud de message */
async function download(node) {
  if (downloader) return downloader(node);
  return wa().downloadMediaMessage(node, 'buffer', {});
}

/** Durée d'un fichier média, en secondes (ffmpeg écrit « Duration: … » sur stderr). */
function probeSeconds(file) {
  return ensureFfmpeg()
    .then((bin) => new Promise((resolve) => {
      execFile(bin, ['-hide_banner', '-i', file], { timeout: 20000 }, (_error, _stdout, stderr) => {
        const match = String(stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (!match) return resolve(null);
        resolve(Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]));
      });
    }))
    .catch(() => null);
}

/**
 * Transcode n'importe quel audio (ou la piste son d'une vidéo) en Ogg/Opus
 * mono 48 kHz, tronqué à `maxSeconds`.
 *
 * @param {Buffer} buffer
 * @param {{maxSeconds?: number}} options
 * @returns {Promise<{buffer: Buffer, seconds: number, sha256: string}>}
 */
async function toOggOpus(buffer, { maxSeconds = MAX_AUDIO_SECONDS } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('audio vide');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toumai-son-'));
  const input = path.join(dir, 'entree.bin');
  const output = path.join(dir, 'sortie.ogg');
  try {
    fs.writeFileSync(input, buffer);
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-t', String(Math.max(1, Math.floor(maxSeconds))),
      // ⚠️ #2932 (GoJoMc) : sans `-map 0:a:0`, un flux Theora (pochette) peut
      // se glisser dans l'Ogg et le son ne joue JAMAIS côté WhatsApp. On ne
      // prend QUE la première piste audio.
      '-map', '0:a:0',
      '-vn',
      '-ac', '1', '-ar', '48000',
      '-c:a', 'libopus', '-b:a', OPUS_BITRATE,
      '-application', 'voip',
      '-f', 'ogg',
      output,
    ], { timeout: 60000 });

    const ogg = fs.readFileSync(output);
    if (!ogg.length) throw new Error('conversion audio vide');
    if (ogg.length > MAX_AUDIO_BYTES) throw new Error('audio trop lourd après conversion');
    const duration = await probeSeconds(output);
    return {
      buffer: ogg,
      // Durée **arrondie** pour le champ `seconds` du message.
      seconds: Math.max(1, Math.round(duration || Math.min(maxSeconds, 5))),
      // Durée **exacte** (float) pour synchroniser l'animation du sticker
      // avec le son — l'arrondi fausserait l'alignement de ±0,5 s.
      duration: duration || Math.min(maxSeconds, 5),
      sha256: crypto.createHash('sha256').update(ogg).digest('base64'),
    };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      // déjà nettoyé
    }
  }
}

/** Ajoute « sound-sha256 » aux métadonnées EXIF que WhatsApp lit. */
async function withSoundSha(webpBuffer, sha256, pack = {}) {
  return addStickerPackMetadata(webpBuffer, {
    ...pack,
    extra: { ...(pack.extra || {}), 'sound-sha256': sha256 },
  });
}

/**
 * Envoie un sticker sonore.
 *
 * @param {object} sock socket Baileys de la session
 * @param {string} chatJid discussion cible
 * @param {{webp: Buffer, ogg: Buffer, seconds: number, quoted?: object}} payload
 * @returns {Promise<object>} le message envoyé
 */
async function sendSoundSticker(sock, chatJid, { webp, ogg, seconds, quoted }) {
  if (!patchStickerAudioProto()) throw new Error('protobuf WhatsApp indisponible');
  const upload = sock.waUploadToServer;
  if (typeof upload !== 'function') throw new Error('envoi de média indisponible sur ce socket');

  const { generateWAMessageContent, prepareWAMessageMedia, generateWAMessageFromContent } = wa();

  const content = await generateWAMessageContent({ sticker: webp }, { upload });
  if (!content?.stickerMessage) throw new Error('sticker non préparé par la bibliothèque');

  const media = await prepareWAMessageMedia(
    { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: false, seconds },
    { upload },
  );
  if (!media?.audioMessage) throw new Error('audio non préparé par la bibliothèque');

  // ⚠️ #2932 (GoJoMc) : le mimetype DOIT être exactement
  // « audio/ogg; codecs=opus » — un simple « audio/ogg » et le sticker
  // s'affiche mais le son ne joue jamais. On force, quel que soit ce que la
  // bibliothèque a écrit.
  media.audioMessage.mimetype = 'audio/ogg; codecs=opus';
  media.audioMessage.ptt = false;
  content.stickerMessage.audioMessage = media.audioMessage;
  if (!String(content.stickerMessage.mimetype || '').includes('webp')) {
    content.stickerMessage.mimetype = 'image/webp';
  }

  const waMessage = generateWAMessageFromContent(chatJid, content, {
    userJid: sock.user?.id,
    quoted,
  });
  await sock.relayMessage(chatJid, waMessage.message, { messageId: waMessage.key.id });
  logger.info(`[soundsticker] envoyé (${Math.round(webp.length / 1024)} Ko sticker, ${seconds} s de son)`);
  return waMessage;
}


module.exports = {
  AUDIO_FIELD,
  TOP_FIELD,
  download,
  setDownloader,
  AUDIO_WIRE_KEY,
  MAX_AUDIO_SECONDS,
  patchStickerAudioProto,
  toOggOpus,
  withSoundSha,
  sendSoundSticker,
  probeSeconds,
};
