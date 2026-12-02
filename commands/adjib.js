'use strict';
const { downloadMediaMessage, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const viewOnceCache = require('../utils/viewOnceCache');
const { isQuotedShielded, PROTECTED_VIEW_ONCE_TEXT } = require('../utils/superAdminShield');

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

// Convertit une valeur Long/nombre en nombre simple.
const num = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v) || 0);

// Prépare le message à renvoyer selon le type de média.
function buildPayload(kind, buffer, node = {}) {
  const caption = '👁️ *Récupéré* ✅';
  if (kind === 'image') return { image: buffer, caption };
  if (kind === 'video') return { video: buffer, caption, mimetype: 'video/mp4' };
  return { audio: buffer, mimetype: node.mimetype || 'audio/mpeg', ptt: Boolean(node.ptt) };
}

module.exports = {
  name: 'adjib',

  execute: async (sock, message) => {
    const chatId = message.key.remoteJid;
    const q = { quoted: message };
    const say = (text) => sock.sendMessage(chatId, { text }, q);
    const react = (e) => sock.sendMessage(chatId, { react: { text: e, key: message.key } }).catch(() => {});

    // On lit la citation (le message auquel l'utilisateur répond)
    const root = unwrap(message.message);
    const ci = root?.extendedTextMessage?.contextInfo || root?.imageMessage?.contextInfo || root?.videoMessage?.contextInfo;
    if (!ci?.quotedMessage && !ci?.stanzaId) {
      return say('👁️ *VUE UNIQUE*\n\n💡 Réponds à un message *vue unique* avec *.adjib* pour l\'ouvrir dans le chat.\n\n_Ou réponds avec n\'importe quel texte/emoji pour recevoir le média en privé du bot._');
    }

    // 🔒 Vue unique d'un numéro protégé : message prêt, rien n'est ouvert.
    if (isQuotedShielded(sock, message)) {
      return sock.sendMessage(chatId, { text: PROTECTED_VIEW_ONCE_TEXT }, q);
    }

    // 1) Cache : le bot a capturé (et déjà téléchargé) la vue unique à son arrivée.
    //    Si le contenu est prêt en mémoire, on l'envoie directement.
    const cached = ci.stanzaId ? viewOnceCache.get(ci.stanzaId) : null;
    if (cached?.bufferPromise) { try { await cached.bufferPromise; } catch (_) {} } // téléchargement encore en cours
    if (cached?.buffer) {
      await react('⏳');
      const cachedNode = cached.message?.[`${cached.type}Message`] || {};
      await sock.sendMessage(chatId, buildPayload(cached.type, cached.buffer, cachedNode), q);
      return react('✅');
    }

    // 2) Sources possibles pour retrouver le média :
    //    - le message capturé dans le cache (avec sa clé d'origine)
    //    - la citation de la réponse
    const sources = [];
    if (cached?.message) {
      sources.push({
        key: cached.key || { remoteJid: chatId, id: ci.stanzaId, participant: ci.participant, fromMe: false },
        content: unwrap(cached.message),
      });
    }
    if (ci.quotedMessage) {
      sources.push({
        key: { remoteJid: chatId, id: ci.stanzaId, participant: ci.participant, fromMe: false },
        content: unwrap(ci.quotedMessage),
      });
    }

    const usable = sources.map((x) => ({ ...x, media: findMedia(x.content) })).filter((x) => x.media);
    if (!usable.length) return say('❌ *Aucune photo, vidéo ou audio trouvé dans ce message.*');
    const media = usable[0].media;
    if (num(media.node.fileLength) > MAX_BYTES) return say('❌ *Média trop lourd (max 64 Mo).*');

    await react('⏳');

    // 3) Téléchargement : on essaie plusieurs méthodes, de la plus fiable à la plus simple.
    let buffer = null;
    for (const src of usable) {
      const msg = { key: src.key, message: src.content };
      try {
        // Avec ré-upload automatique si WhatsApp a perdu le fichier
        buffer = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
      } catch (_) {
        // Sans ré-upload
        try { buffer = await downloadMediaMessage(msg, 'buffer', {}); } catch (_) {}
        // Dernier recours : téléchargement direct du contenu
        if ((!buffer || !buffer.length) && typeof downloadContentFromMessage === 'function') {
          try {
            const chunks = [];
            for await (const c of await downloadContentFromMessage(src.media.node, src.media.kind)) chunks.push(c);
            buffer = Buffer.concat(chunks);
          } catch (_) {}
        }
      }
      if (buffer && buffer.length) break;
    }

    if (!buffer || !buffer.length) {
      await react('❌');
      return say('❌ *Impossible de télécharger ce média (expiré ou déjà ouvert).*');
    }

    // 4) Envoi du média récupéré dans le chat
    await sock.sendMessage(chatId, buildPayload(media.kind, buffer, media.node), q);
    await react('✅');
  },
};
