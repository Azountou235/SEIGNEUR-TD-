const { getBuffer, hasSource } = require('../utils/mediaBuffer');
const viewOnceCache = require('../utils/viewOnceCache');
const { isQuotedShielded, PROTECTED_VIEW_ONCE_TEXT } = require('../utils/superAdminShield');

module.exports = {
  name: 'adjib',
  execute: async (sock, msg) => {
    const chatJid = msg.key.remoteJid;
    const ctx = msg.message?.extendedTextMessage?.contextInfo;
    const quoted = ctx?.quotedMessage;
    const stanzaId = ctx?.stanzaId;

    if (!quoted && !stanzaId) {
      await sock.sendMessage(chatJid, {
        text: '👁️ *VUE UNIQUE*\n\n💡 Réponds à un message *vue unique* avec *.adjib* pour l\'ouvrir dans le chat.\n\n_Ou réponds avec n\'importe quel texte/emoji pour recevoir le média en privé du bot._',
      }, { quoted: msg });
      return;
    }

    // 🔒 Vue unique d'un numéro protégé : message prêt, rien n'est ouvert.
    if (isQuotedShielded(sock, msg)) {
      await sock.sendMessage(chatJid, { text: PROTECTED_VIEW_ONCE_TEXT }, { quoted: msg });
      return;
    }

    try {
      let type = null;
      let sourceMessage = null;
      let cachedVO = null;

      // 1) cache d'abord : le média a été capturé (et téléchargé) à l'arrivée,
      //    c'est la seule source fiable après ouverture de la vue unique.
      if (stanzaId) {
        cachedVO = viewOnceCache.get(stanzaId);
        if (cachedVO) {
          type = cachedVO.type;
          sourceMessage = cachedVO.message;
        }
      }

      // 2) repli sur la citation, seulement si elle contient encore une source
      if (!sourceMessage && quoted) {
        const unwrapped = quoted.viewOnceMessageV2?.message
          || quoted.viewOnceMessageV2Extension?.message
          || quoted.viewOnceMessage?.message
          || quoted;
        const pick = unwrapped?.imageMessage ? ['image', unwrapped.imageMessage]
          : unwrapped?.videoMessage ? ['video', unwrapped.videoMessage]
          : unwrapped?.audioMessage ? ['audio', unwrapped.audioMessage] : null;
        if (pick && hasSource(pick[1])) { type = pick[0]; sourceMessage = unwrapped; }
      }

      if (!sourceMessage) {
        await sock.sendMessage(chatJid, { text: '❌ Média introuvable. La vue unique a été reçue avant que le bot ne la capture, ou elle a expiré.' }, { quoted: msg });
        return;
      }

      const content = sourceMessage[`${type}Message`];
      const buffer = await getBuffer(sock, cachedVO, type, content);

      if (type === 'image') {
        await sock.sendMessage(chatJid, { image: buffer, caption: content.caption || '' }, { quoted: msg });
      } else if (type === 'video') {
        await sock.sendMessage(chatJid, {
          video: buffer,
          caption: content.caption || '',
          gifPlayback: content.gifPlayback || false,
        }, { quoted: msg });
      } else if (type === 'audio') {
        await sock.sendMessage(chatJid, {
          audio: buffer,
          mimetype: content.mimetype || 'audio/ogg; codecs=opus',
          ptt: content.ptt !== false,
        }, { quoted: msg });
      }
    } catch (e) {
      await sock.sendMessage(chatJid, { text: `❌ Erreur lors de l'extraction du média : ${e.message}` }, { quoted: msg });
    }
  },
};
