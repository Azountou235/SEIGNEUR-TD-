// .socket — identité d'appareil (classe d'appareil présentée à WhatsApp) d'UN SEUL numéro,
// sans toucher aux autres sessions. Reprise de la commande du bot de référence (partie identité).
//
//   .socket              état : identité décidée, tuple navigateur, compte Business ou non
//   .socket android      identité téléphone (vues uniques)
//   .socket smb          identité téléphone Business (SMB_ANDROID, issue Baileys #2782)
//   .socket web          identité navigateur
//   .socket reset        revenir à l'élection automatique (par défaut)
//   .socket restart      reconnexion de ce numéro (reprise automatique en moins d'une minute)
//
// Le réglage est écrit dans le settings.json du numéro : seul CE numéro change, à sa prochaine
// connexion. ⚠️ L'identité est fixée par WhatsApp à la LIAISON : changer le réglage ne rend pas
// les vues uniques à une session déjà liée en navigateur.
const { isOwner } = require('../utils/isOwner');
const sessionContext = require('../utils/sessionContext');
// Nom exact : deviceIdentity.js (i majuscule) ; les écritures « deviceidentity » / « deviceldentity » sont acceptées.
function loadDeviceIdentity() {
  for (const name of ['../utils/deviceIdentity', '../utils/deviceidentity', '../utils/deviceldentity']) {
    try { return require(name); } catch (error) {
      if (!(error.code === 'MODULE_NOT_FOUND' && String(error.message).split('\n')[0].includes(name.slice(9)))) throw error;
    }
  }
  throw new Error('utils/deviceIdentity.js est introuvable (nom attendu : deviceIdentity.js, avec un i majuscule)');
}
const deviceIdentity = loadDeviceIdentity();

const USAGE = [
  '🔌 *SOCKET — identité de CE numéro*',
  '',
  '◦ `.socket`            état',
  '◦ `.socket android`    identité téléphone (vues uniques)',
  '◦ `.socket smb`        identité téléphone Business (SMB_ANDROID)',
  '◦ `.socket web`        identité navigateur',
  '◦ `.socket reset`      élection automatique (défaut)',
  '◦ `.socket restart`    reconnexion de ce numéro',
].join('\n');

module.exports = {
  name: 'socket',
  aliases: ['sock', 'identite'],
  execute: async (sock, msg, args = []) => {
    const chatJid = msg.key.remoteJid;
    const say = (text) => sock.sendMessage(chatJid, { text }, { quoted: msg });

    if (!isOwner(msg)) {
      await say('🔒 Réservé au propriétaire.');
      return;
    }

    const sessionId = sessionContext.currentSessionId();
    const action = String(args[0] || '').toLowerCase();
    const state = () => {
      const d = deviceIdentity.describe(sessionId);
      return [
        '🔌 *Identité de ce numéro*',
        `• décidée : *${d.mode}* (${d.browser})`,
        `• compte : ${d.business ? '*WhatsApp Business*' : 'WhatsApp standard'}`,
        `• réglage de ce numéro : ${d.perSession || 'automatique'}`,
        `• identité en cours de connexion : ${sock.__identity || '?'}`,
      ].join('\n');
    };

    if (!action || action === 'status' || action === 'etat') {
      await say(`${state()}\n\n${USAGE}`);
      return;
    }

    if (action === 'android' || action === 'smb' || action === 'web') {
      deviceIdentity.setForSession(sessionId, action);
      await say(`✅ Identité de ce numéro réglée sur *${action}*.\n\nRedémarre le bot (ou tape *.socket restart*) pour qu'elle s'applique.\n\n${state()}`);
      return;
    }

    if (action === 'reset' || action === 'auto') {
      deviceIdentity.clearForSession(sessionId);
      await say(`✅ Réglage effacé : élection automatique.\n\nRedémarre le bot (ou tape *.socket restart*).\n\n${state()}`);
      return;
    }

    if (action === 'restart') {
      await say('🔄 Reconnexion de ce numéro… (reprise automatique en moins d\'une minute)');
      require('../utils/sessionManager').stopSession(sessionId);
      return;
    }

    await say(USAGE);
  },
};
