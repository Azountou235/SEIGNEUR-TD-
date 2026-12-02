'use strict';
const { isQuotedShielded, PROTECTED_VIEW_ONCE_TEXT } = require('../utils/superAdminShield');
const { recover, buildPayload } = require('../utils/viewOnceRecover');

// Messages d'erreur affichés selon la cause de l'échec
const ERRORS = {
  nomedia: '❌ *Aucune photo, vidéo ou audio trouvé dans ce message.*',
  toobig: '❌ *Média trop lourd (max 64 Mo).*',
};

module.exports = {
  name: 'adjib',

  execute: async (sock, message) => {
    const chatId = message.key.remoteJid;
    const q = { quoted: message };
    const say = (text) => sock.sendMessage(chatId, { text }, q);
    const react = (e) => sock.sendMessage(chatId, { react: { text: e, key: message.key } }).catch(() => {});

    // 🔒 Vue unique d'un numéro protégé : message prêt, rien n'est ouvert.
    if (isQuotedShielded(sock, message)) {
      return sock.sendMessage(chatId, { text: PROTECTED_VIEW_ONCE_TEXT }, q);
    }

    await react('⏳');

    // Toute la logique (cache, citation, téléchargement) est dans utils/viewOnceRecover.js
    const res = await recover(sock, message);

    if (!res.ok && res.error === 'usage') {
      await react('❌');
      return say('👁️ *VUE UNIQUE*\n\n💡 Réponds à un message *vue unique* avec *.adjib* pour l\'ouvrir dans le chat.\n\n_Ou réponds avec n\'importe quel texte/emoji pour recevoir le média en privé du bot._');
    }
    if (!res.ok) {
      await react('❌');
      if (ERRORS[res.error]) return say(ERRORS[res.error]);
      return say(`❌ *Impossible de télécharger ce média (expiré ou déjà ouvert).*\n\n🔎 Debug : ${res.debug}`);
    }

    // Envoi du média récupéré dans le chat
    await sock.sendMessage(chatId, buildPayload(res.kind, res.buffer, res.node), q);
    await react('✅');
  },
};
