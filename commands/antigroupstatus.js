const { isOwner } = require('../utils/isOwner');
const { isSenderAdmin, isBotAdmin } = require('../utils/isAdmin');
const groupSettingsStore = require('../utils/groupSettingsStore');

// .antigroupstatus — gère les STATUTS DE GROUPE : les statuts que les membres publient DANS le groupe
// (texte, photo, vidéo, vocal affichés dans l'onglet « Statuts » du groupe).
// À ne pas confondre avec .antigroupmention, qui gère les statuts PERSONNELS qui mentionnent le groupe.
// Le réglage est stocké sous la clé 'antigs' (lue par events/messages.js).
// Alias : .antigs / .antistatusgroupe
module.exports = {
  name: 'antigroupstatus',
  aliases: ['antigs', 'antistatusgroupe'],
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    if (!chatJid.endsWith('@g.us')) {
      await sock.sendMessage(chatJid, { text: '⚠️ Cette commande ne fonctionne que dans un groupe.' }, { quoted: msg });
      return;
    }

    const senderJid = msg.key.participant || chatJid;
    const metadata = await sock.groupMetadata(chatJid);
    if (!isOwner(msg) && !isSenderAdmin(metadata, senderJid)) {
      await sock.sendMessage(chatJid, { text: '🚫 Seul un admin du groupe peut utiliser cette commande.' }, { quoted: msg });
      return;
    }

    const sub = (args[0] || '').toLowerCase();
    if (!['off', 'delete', 'warn', 'kick'].includes(sub)) {
      const current = groupSettingsStore.get(chatJid, 'antigs', 'off');
      await sock.sendMessage(chatJid, {
        text: `Antigroupstatus est actuellement : *${current}*\n\nGère les *statuts de groupe* publiés dans ce groupe par les membres (les admins et le propriétaire sont exemptés).\n_Les statuts personnels qui mentionnent le groupe relèvent de .antigroupmention._\n\nUsage :\n.antigroupstatus off — désactivé\n.antigroupstatus delete — supprime le statut de groupe\n.antigroupstatus warn — supprime + avertit, expulse après 3\n.antigroupstatus kick — supprime + expulse directement\n\n⚠️ Le bot doit être admin du groupe.`,
      }, { quoted: msg });
      return;
    }

    groupSettingsStore.set(chatJid, 'antigs', sub);

    let text = `✅ Antigroupstatus réglé sur *${sub}*.`;
    if (sub !== 'off' && !isBotAdmin(sock, metadata)) {
      text += '\n\n⚠️ Je ne suis pas admin de ce groupe : je ne pourrai rien supprimer tant que je ne le suis pas.';
    }
    await sock.sendMessage(chatJid, { text }, { quoted: msg });
  },
};
