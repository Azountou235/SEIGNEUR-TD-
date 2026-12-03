const { currentSessionId } = require('./sessionContext');

// Cache des médias à vue unique, capturés dès l'arrivée du message (WhatsApp
// retire le média réel des citations après coup). SÉPARÉ PAR SESSION : une
// session ne peut pas lire ce qu'une autre a capturé.
const CACHE_LIMIT = 300;
const cache = new Map(); // key: `${session}|${messageId}` -> { message, type, senderJid, remoteJid }

const keyOf = (id) => `${currentSessionId()}|${id}`;

function set(id, entry) {
  if (!id) return;
  // Même objet (pas de copie) : le téléchargement en arrière-plan (mediaBuffer.prefetch)
  // y attache le buffer une fois prêt.
  cache.set(keyOf(id), Object.assign(entry, { timestamp: Date.now() }));
  if (cache.size > CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
}

function get(id) {
  return id ? (cache.get(keyOf(id)) || null) : null;
}

function clear() {
  const size = cache.size;
  cache.clear();
  return size;
}

// Résumé pour le diagnostic : combien de vues uniques ce numéro a capturées,
// et les identifiants des dernières.
function stats() {
  const prefix = `${currentSessionId()}|`;
  const ids = [];
  for (const k of cache.keys()) if (k.startsWith(prefix)) ids.push(k.slice(prefix.length));
  return { total: ids.length, recent: ids.slice(-3) };
}

// Vues uniques que WhatsApp n'a PAS livrées à ce bot (message vide / "stub").
// Sert à afficher un message clair au lieu d'une erreur de téléchargement.
const stubs = new Set();
function markStub(id) {
  if (!id) return;
  stubs.add(keyOf(id));
  if (stubs.size > 300) stubs.delete(stubs.values().next().value);
}
function isStub(id) {
  return !!id && stubs.has(keyOf(id));
}

module.exports = { set, get, clear, stats, markStub, isStub };
