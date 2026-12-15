'use strict';
const { isQuotedShielded, PROTECTED_VIEW_ONCE_TEXT } = require('../utils/superAdminShield');
const { recover, buildPayload, explain, unwrap } = require('../utils/viewOnceRecover');

// .adjib : réponds à une vue unique (photo, vidéo ou vocal) avec .adjib → le média est
// renvoyé dans le chat. Toute la logique de récupération (cache, citation, téléchargement)
// est dans utils/viewOnceRecover.js, partagée avec la réponse texte/emoji (envoi en privé).
module.exports = {
  name: 'adjib',

  execute: async (sock, message) => {
    const chatId = message.key.remoteJid;
    const q = { quoted: message };
    const say = (text) => sock.sendMessage(chatId, { text }, q);
    const react = (e) => sock.sendMessage(chatId, { react: { text: e, key: message.key } }).catch(() => {});

    try {
      // Aucune citation : mode d'emploi
      const root = unwrap(message.message); // chats à messages temporaires : contenu sous une enveloppe
      const ctx = root?.extendedTextMessage?.contextInfo || root?.imageMessage?.contextInfo || root?.videoMessage?.contextInfo;
      if (!ctx?.quotedMessage && !ctx?.stanzaId) {
        return say('👁️ *VUE UNIQUE*\n\n💡 Réponds à un message *vue unique* avec *.adjib* pour l\'ouvrir dans le chat.\n\n_Ou réponds avec n\'importe quel texte/emoji pour recevoir le média en privé du bot._');
      }

      // 🔒 Vue unique d'un numéro protégé : message prêt, rien n'est ouvert.
      if (isQuotedShielded(sock, message)) {
        return sock.sendMessage(chatId, { text: PROTECTED_VIEW_ONCE_TEXT }, q);
      }

      await react('⏳');
      const res = await recover(sock, message);
      if (!res.ok) {
        await react('❌');
        return say(explain(res));
      }

      // Envoi du média récupéré dans le chat
      await sock.sendMessage(chatId, buildPayload(res.kind, res.buffer, res.node), q);
      await react('✅');
    } catch (e) {
      // Jamais de plantage : message clair dans le chat
      await react('❌');
      return say(`❌ *Erreur pendant la récupération :* ${String(e?.message || e).slice(0, 150)}`).catch(() => {});
    }
  },
};
