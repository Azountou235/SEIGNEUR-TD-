const { currentSessionId } = require('./sessionContext');

const CACHE_LIMIT = 500;
// Le cache est séparé PAR SESSION : une session ne peut pas lire les messages
// mis en cache par une autre (sinon elle pourrait récupérer un message supprimé
// ou modifié qu'elle n'avait pas le droit de garder).
//
// La clé est `session|identifiant du message`, SANS le JID de la discussion :
// WhatsApp peut donner le même chat tantôt en @lid, tantôt en @s.whatsapp.net
// (remoteJid / remoteJidAlt). Avec le JID dans la clé, la suppression ou la
// modification d'un message ne retrouvait pas l'original en cache. Les
// identifiants de message sont uniques, donc aucun risque de mélange.
const cache = new Map(); // `${session}|${id}` -> { type, text, rawMessage, senderJid, timestamp }

const keyOf = (id) => `${currentSessionId()}|${id}`;

function set(remoteJid, id, data) {
  if (!id) return;
  // Même objet (pas de copie) : le téléchargement en arrière-plan (mediaBuffer.prefetch)
  // y attache le buffer une fois prêt.
  cache.set(keyOf(id), Object.assign(data, { timestamp: Date.now() }));

  if (cache.size > CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

// `remoteJid` est gardé dans la signature (les appelants existants le passent) mais ignoré.
function get(remoteJid, id) {
  return id ? (cache.get(keyOf(id)) || null) : null;
}

function clear() {
  const size = cache.size;
  cache.clear();
  return size;
}

module.exports = { set, get, clear };
