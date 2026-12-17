'use strict';
/**
 * utils/viewOnceRecover.js
 * ------------------------
 * Logique UNIQUE de récupération des vues uniques (photo, vidéo, vocal).
 * Reprise à l'identique du code .vv qui fonctionne, et partagée par :
 *   - .adjib (ouvre dans le chat)
 *   - la réponse texte/emoji (envoi en privé)
 *   - .cool et le mode auto (envoi en privé au propriétaire)
 */
const { downloadMediaMessage, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const viewOnceCache = require('./viewOnceCache');

// Taille maximale acceptée pour un média (64 Mo)
const MAX_BYTES = 64 * 1024 * 1024;

// Retire toutes les enveloppes (vue unique, éphémère, légende, message édité)
// pour arriver au vrai contenu du message.
function unwrap(msg) {
  let cur = msg;
  for (let i = 0; i < 8 && cur; i++) {
    const inner = cur.viewOnceMessageV2?.message
      || cur.viewOnceMessageV2Extension?.message
      || cur.viewOnceMessage?.message
      || cur.ephemeralMessage?.message
      || cur.documentWithCaptionMessage?.message
      || cur.editedMessage?.message;
    if (!inner) break;
    cur = inner;
  }
  return cur || null;
}

// Cherche un média (photo, vidéo ou vocal) dans le contenu du message.
function findMedia(content) {
  if (!content) return null;
  if (content.imageMessage) return { kind: 'image', node: content.imageMessage };
  if (content.videoMessage) return { kind: 'video', node: content.videoMessage };
  if (content.audioMessage) return { kind: 'audio', node: content.audioMessage };
  return null;
}

// Ce que le bot sait de CETTE session (posé par sessionManager) : sert à expliquer un échec précisément.
function sessionInfo(sock) {
  return {
    sessionId: sock?.__sessionId,
    identity: sock?.__identity,
    business: /^smb/i.test(String(sock?.__creds?.platform || '')),
    identityDiag: sock?.__identityDiag,
  };
}

// Le média porte-t-il une clé de déchiffrement non vide ?
const hasMediaKey = (node) => !!(node && node.mediaKey && node.mediaKey.length > 0);

// Convertit une valeur Long/nombre en nombre simple.
const num = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v) || 0);

// Prépare le message à renvoyer selon le type de média.
function buildPayload(kind, buffer, node = {}, caption = '') {
  if (kind === 'image') return { image: buffer, caption };
  if (kind === 'video') return { video: buffer, caption, mimetype: 'video/mp4' };
  return { audio: buffer, mimetype: node.mimetype || 'audio/mpeg', ptt: Boolean(node.ptt) };
}

// Télécharge le média : plusieurs méthodes, de la plus fiable à la plus simple.
// `sources` = [{ key, content, media }]. Retourne { buffer, media, lastError }.
async function downloadChain(sock, sources) {
  let buffer = null;
  let lastError = null;
  let media = sources[0]?.media || null;

  for (const src of sources) {
    // La demande de ré-upload dépend de `fromMe` : une vue unique envoyée par le
    // bot ne se redemande pas comme une vue reçue. On essaie donc la clé telle
    // quelle, puis avec `fromMe` inversé.
    const keys = [src.key, { ...src.key, fromMe: !src.key?.fromMe }];
    for (const key of keys) {
      const msg = { key, message: src.content };
      try {
        // Avec ré-upload automatique si WhatsApp a perdu le fichier
        buffer = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
      } catch (e1) {
        lastError = e1;
        // Sans ré-upload
        try { buffer = await downloadMediaMessage(msg, 'buffer', {}); } catch (e2) { lastError = e2; }
      }
      if (buffer && buffer.length) break;
    }
    // Dernier recours : téléchargement direct du contenu
    if ((!buffer || !buffer.length) && typeof downloadContentFromMessage === 'function') {
      try {
        const chunks = [];
        for await (const c of await downloadContentFromMessage(src.media.node, src.media.kind)) chunks.push(c);
        buffer = Buffer.concat(chunks);
      } catch (e3) { lastError = e3; }
    }
    if (buffer && buffer.length) { media = src.media; break; }
  }
  return { buffer: buffer && buffer.length ? buffer : null, media, lastError };
}

// Détails de diagnostic ajoutés aux messages d'erreur (visibles directement dans WhatsApp).
function diagnose(ci) {
  try {
    const st = viewOnceCache.stats();
    const q = ci.quotedMessage ? Object.keys(ci.quotedMessage).join(',') : 'aucune';
    return `\n• id demandé : ${ci.stanzaId || '?'}\n• vues uniques capturées par ce numéro : ${st.total}${st.recent.length ? ` (dernières : ${st.recent.join(', ')})` : ''}\n• contenu de la citation : ${q}`;
  } catch (_) {
    return '';
  }
}

/**
 * Récupère la vue unique à laquelle `message` répond.
 * Retourne :
 *   { ok: true, kind, buffer, node }
 *   { ok: false, error: 'usage' | 'nomedia' | 'toobig' | 'download' | 'stub', debug }
 */
async function recover(sock, message) {
  const chatId = message.key.remoteJid;

  // On lit la citation (le message auquel l'utilisateur répond)
  const root = unwrap(message.message);
  const ci = root?.extendedTextMessage?.contextInfo || root?.imageMessage?.contextInfo || root?.videoMessage?.contextInfo;
  if (!ci?.quotedMessage && !ci?.stanzaId) return { ok: false, error: 'usage' };

  // 1) Cache : le bot a capturé (et déjà téléchargé) la vue unique à son arrivée.
  const cached = ci.stanzaId ? viewOnceCache.get(ci.stanzaId) : null;
  if (cached?.bufferPromise) { try { await cached.bufferPromise; } catch (_) {} } // téléchargement encore en cours
  if (cached?.buffer) {
    const node = cached.message?.[`${cached.type}Message`] || {};
    return { ok: true, kind: cached.type, buffer: cached.buffer, node };
  }

  // WhatsApp n'a jamais livré le contenu de cette vue unique à ce bot (appareil de type web) :
  // inutile d'essayer de télécharger, la citation a une clé vide.
  if (!cached && viewOnceCache.isStub(ci.stanzaId)) return { ok: false, error: 'stub', ...sessionInfo(sock) };

  // 2) Sources possibles pour retrouver le média :
  //    - le message capturé dans le cache (avec sa clé d'origine)
  //    - la citation de la réponse
  const baseKey = { remoteJid: chatId, id: ci.stanzaId, participant: ci.participant, fromMe: false };
  const sources = [];
  if (cached?.message) sources.push({ key: cached.key || baseKey, content: unwrap(cached.message) });
  if (ci.quotedMessage) sources.push({ key: baseKey, content: unwrap(ci.quotedMessage) });

  const usable = sources.map((x) => ({ ...x, media: findMedia(x.content) })).filter((x) => x.media);
  if (!usable.length) return { ok: false, error: 'nomedia', debug: `aucun média dans la citation${diagnose(ci)}` };
  if (num(usable[0].media.node.fileLength) > MAX_BYTES) return { ok: false, error: 'toobig' };

  // Une citation dont la clé média est vide (issue Baileys #2907) ne peut JAMAIS être
  // téléchargée : WhatsApp n'a pas transmis le contenu à cet appareil. Inutile d'essayer.
  if (!usable.some((x) => hasMediaKey(x.media.node))) {
    return { ok: false, error: 'withheld', ...sessionInfo(sock), debug: `clé média vide • cache=${cached ? 'oui' : 'non'}${diagnose(ci)}` };
  }

  // 3) Téléchargement
  const { buffer, media, lastError } = await downloadChain(sock, usable.filter((x) => hasMediaKey(x.media.node)));
  if (!buffer) {
    const hasUrl = !!(usable[0].media.node.url || usable[0].media.node.directPath);
    return {
      ok: false,
      error: 'download',
      debug: `cache=${cached ? 'oui' : 'non'} • url=${hasUrl ? 'oui' : 'non'} • erreur=${String(lastError?.message || 'aucune').slice(0, 120)}${diagnose(ci)}`,
    };
  }
  return { ok: true, kind: media.kind, buffer, node: media.node };
}

/** Contenu d'une entrée du cache (mode auto) : copie en mémoire, sinon téléchargement. */
async function bufferFromCached(sock, cached) {
  if (cached?.bufferPromise) { try { await cached.bufferPromise; } catch (_) {} }
  if (cached?.buffer) return cached.buffer;
  const content = unwrap(cached?.message);
  const media = findMedia(content);
  if (!media) return null;
  const { buffer } = await downloadChain(sock, [{ key: cached.key || {}, content, media }]);
  return buffer;
}

/**
 * Message à afficher pour un échec de `recover()` (`res` = { error, debug }).
 * Partagé par .adjib et par la réponse texte/emoji.
 */
function explain(res) {
  const debug = res?.debug ? `\n\n🔎 Détail : ${res.debug}` : '';
  switch (res?.error) {
    case 'stub':
    case 'withheld': {
      const id = res.sessionId || 'ton-numéro';
      const identite = res.identity || 'web';
      let cause;
      if (res.business && res.identity !== 'smb') {
        cause = `• Ton compte est *WhatsApp Business* en identité *${identite}* (repli ou réglage manuel) : WhatsApp ne livre pas les vues uniques dans ce cas.\n`
          + '• Tape *.socket reset* puis redémarre le bot : l\'identité Business sera appliquée automatiquement.';
      } else if (res.business) {
        cause = '• Ton compte est *WhatsApp Business* en identité Business (SMB_ANDROID), mais WhatsApp n\'a pas livré cette vue unique.\n'
          + '• Teste avec une *nouvelle* vue unique envoyée après le dernier redémarrage. Si ça reste vide, c\'est une limite côté WhatsApp pour ce compte (l\'identité est fixée à la liaison).';
      } else if (identite === 'web') {
        cause = '• Ce numéro est en identité *web*. Tape *.socket reset* puis redémarre le bot : il passera en identité Android.';
      } else {
        cause = `• Ce numéro est en identité *${identite}* : si cette vue unique est arrivée avant le démarrage du bot, elle est perdue. Teste avec une *nouvelle* vue unique.`;
      }
      const diag = res.identityDiag && res.identity !== 'smb' ? `\n\n🧬 Identité : ${res.identityDiag}` : '';
      return '❌ *WhatsApp n\'a pas transmis le contenu de cette vue unique à ce bot.*\n\n'
        + 'Il n\'a reçu qu\'une enveloppe vide : aucun code ne peut la rouvrir.\n'
        + `${cause}\n`
        + '• Une vue unique reçue *avant* le démarrage du bot ne peut plus être récupérée.'
        + diag
        + debug;
    }
    case 'nomedia':
      return `❌ *Aucune photo, vidéo ou audio trouvé dans ce message.*${debug}`;
    case 'toobig':
      return '❌ *Média trop lourd (max 64 Mo).*';
    case 'usage':
      return '👁️ Réponds à un message *vue unique*.';
    default:
      return `❌ *Impossible de télécharger ce média (expiré ou déjà ouvert).*${debug}`;
  }
}

module.exports = { unwrap, findMedia, buildPayload, downloadChain, recover, bufferFromCached, explain };
