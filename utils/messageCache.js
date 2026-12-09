/**
 * utils/mediaBuffer.js
 * --------------------
 * Télécharge les médias au bon moment et garde le contenu en mémoire.
 *
 * Pourquoi : quand on répond à une vue unique, ou quand un message est
 * supprimé/modifié, WhatsApp retire l'url/directPath du média (ou supprime
 * le fichier du serveur). Télécharger APRÈS coup donne l'erreur
 * "No valid media URL or directPath present in message".
 * Solution : télécharger le média dès son arrivée (prefetch) et le garder.
 */
const { downloadMediaMessage, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const logger = require('./logger');

const MAX_TOTAL_BYTES = 150 * 1024 * 1024; // budget mémoire global pour les buffers
const queue = [];                          // entrées qui portent un buffer (ordre d'arrivée)
let totalBytes = 0;

const hasSource = (content) => !!(content && (content.url || content.directPath));

function trim() {
  while (totalBytes > MAX_TOTAL_BYTES && queue.length) {
    const old = queue.shift();
    if (old?.buffer) {
      totalBytes -= old.buffer.length;
      old.buffer = null;
    }
  }
}

/**
 * Télécharge un média en essayant plusieurs méthodes (comme .adjib) :
 * 1) avec ré-upload automatique si WhatsApp a perdu le fichier,
 * 2) sans ré-upload,
 * 3) téléchargement direct du contenu (dernier recours).
 */
async function downloadContent(sock, type, content, key) {
  if (!content) throw new Error('Média introuvable');
  const wrapper = { key: key || {}, message: { [`${type}Message`]: content } };
  let buffer = null;
  let lastError = null;

  try {
    const ctx = sock && typeof sock.updateMediaMessage === 'function'
      ? { reuploadRequest: sock.updateMediaMessage }
      : {};
    buffer = await downloadMediaMessage(wrapper, 'buffer', {}, ctx);
  } catch (e) {
    lastError = e;
    try { buffer = await downloadMediaMessage(wrapper, 'buffer', {}); } catch (e2) { lastError = e2; }
    if ((!buffer || !buffer.length) && typeof downloadContentFromMessage === 'function') {
      try {
        const chunks = [];
        for await (const c of await downloadContentFromMessage(content, type)) chunks.push(c);
        buffer = Buffer.concat(chunks);
      } catch (e3) { lastError = e3; }
    }
  }

  if (!buffer || !buffer.length) throw lastError || new Error('Téléchargement impossible');
  return buffer;
}

/**
 * Lance le téléchargement en arrière-plan et l'attache à `entry`
 * (entry.buffer une fois prêt, entry.bufferPromise en attendant).
 * Ne bloque jamais le traitement du message.
 */
function prefetch(sock, entry, type, content, key, maxBytes = 25 * 1024 * 1024) {
  if (!entry) return null;
  if (!hasSource(content)) {
    logger.warn(`[mediaBuffer] ${type} reçu SANS url/directPath — impossible de le télécharger à l'arrivée.`);
    return null;
  }
  const declared = Number(content.fileLength?.toString?.() || content.fileLength || 0);
  if (declared && declared > maxBytes) return null;

  entry.bufferPromise = downloadContent(sock, type, content, key)
    .then((buf) => {
      if (buf && buf.length <= maxBytes) {
        entry.buffer = buf;
        totalBytes += buf.length;
        queue.push(entry);
        trim();
      }
      return entry.buffer || null;
    })
    .catch((e) => {
      logger.warn(`[mediaBuffer] Téléchargement à l'arrivée échoué (${type}) : ${e?.message || e}`);
      return null;
    })
    .finally(() => { entry.bufferPromise = null; });
  return entry.bufferPromise;
}

/**
 * Récupère le contenu d'un média : buffer en cache > téléchargement en
 * cours > téléchargement direct (dernier recours).
 */
async function getBuffer(sock, entry, type, content) {
  if (entry?.buffer) return entry.buffer;
  if (entry?.bufferPromise) {
    const b = await entry.bufferPromise;
    if (b) return b;
  }
  if (!hasSource(content)) {
    throw new Error("Le média n'a pas été capturé à temps (active .antidelete / .auto avant l'envoi du message).");
  }
  return downloadContent(sock, type, content, entry?.key);
}

module.exports = { hasSource, downloadContent, prefetch, getBuffer };
