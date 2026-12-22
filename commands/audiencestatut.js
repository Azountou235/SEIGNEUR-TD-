// .statusaudience — qui voit les statuts publiés par le bot (.tostatus) ?
//
//   .statusaudience        réglage de confidentialité du statut lu sur WhatsApp, contacts connus,
//                          et nombre de personnes qui verraient un statut maintenant
//   .statusaudience sync   redemande à WhatsApp les contacts et le réglage du statut (une fois suffit ;
//                          à refaire si tu as ajouté/supprimé beaucoup de contacts)
//
// Le bot suit le réglage de WhatsApp : « Mes contacts », « Mes contacts, sauf… » ou « Partager
// uniquement avec… ». Voir utils/statusAudience.js. Une liste imposée avec .setstatusviewers passe avant.
const { isOwner } = require('../utils/isOwner');
const settingsStore = require('../utils/settingsStore');
const statusAudience = require('../utils/statusAudience');

function when(ms) {
  if (!ms) return 'jamais';
  return new Date(ms).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
}

module.exports = {
  name: 'statusaudience',
  aliases: ['audiencestatut', 'statusaud'],
  execute: async (sock, msg, args = []) => {
    const chatJid = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatJid, { text }, { quoted: msg });

    if (!isOwner(msg)) return reply('🚫 Réservé au propriétaire.');

    const action = String(args[0] || '').toLowerCase();
    try {
      if (action === 'sync') {
        await reply('🔄 Synchronisation des contacts et du réglage de statut… (jusqu\'à une minute)');
        await statusAudience.forceSync(sock);
      }
      const manual = settingsStore.get('statusViewers', []);
      const info = statusAudience.summary(sock);
      const audience = await statusAudience.buildAudience(sock, { manual });

      const lines = [
        '👥 *Audience de tes statuts*',
        `• réglage WhatsApp : *${info.privacy}*${info.listed ? ` (${info.listed} numéro(s) dans la liste)` : ''}`,
        `• contacts enregistrés connus : *${info.contacts}*`,
        `• dernière synchronisation : ${when(info.syncedAt)}`,
      ];
      if (manual.length) lines.push(`• ⚠️ liste imposée avec .setstatusviewers : ${manual.length} numéro(s) (elle remplace le réglage WhatsApp)`);
      lines.push(
        audience.known
          ? `\n✅ Un statut publié maintenant serait vu par *${audience.people}* personne(s) — ${audience.label}${audience.excluded ? `, ${audience.excluded} exclu(s)` : ''}.`
          : '\n❌ Contacts pas encore connus : tape *.statusaudience sync*.',
      );
      return reply(lines.join('\n'));
    } catch (error) {
      return reply(`❌ ${error.message}`);
    }
  },
};
