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
const { downloadMediaMessage } = require('@whiskeysockets/baileys');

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

/** Télécharge un média (avec re-upload automatique si le serveur l'a perdu). */
async function downloadContent(sock, type, content, key) {
  if (!content) throw new Error('Média introuvable');
  const wrapper = { key: key || {}, message: { [`${type}Message`]: content } };
  const ctx = sock && typeof sock.updateMediaMessage === 'function'
    ? { reuploadRequest: sock.updateMediaMessage }
    : {};
  return downloadMediaMessage(wrapper, 'buffer', {}, ctx);
}

/**
 * Lance le téléchargement en arrière-plan et l'attache à `entry`
 * (entry.buffer une fois prêt, entry.bufferPromise en attendant).
 * Ne bloque jamais le traitement du message.
 */
function prefetch(sock, entry, type, content, key, maxBytes = 25 * 1024 * 1024) {
  if (!entry || !hasSource(content)) return null;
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
    .catch(() => null)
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
