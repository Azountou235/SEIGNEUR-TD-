// .audio — recherche et télécharge l'audio d'une vidéo YouTube (sans API externe)
const { download, friendlyError, target } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

module.exports = {
  name: 'audio',
  description: "Cherche et télécharge l'audio d'une vidéo YouTube. Usage : .audio <titre ou lien>",
  execute: async (sock, msg, args) => {
    const jid = msg.key.remoteJid;
    const query = args.join(' ').trim();
    if (!query) {
      await sock.sendMessage(jid, { text: '🎵 *AUDIO*\n\nExemple :\n.audio Shape of You' }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, jid, msg);
    try {
      const { buffer, title } = await download(target(query), { audioOnly: true });
      const fileName = `${(title || 'audio').replace(/[\\/:*?"<>|]/g, '').trim() || 'audio'}.mp3`;
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mpeg', fileName, ptt: false }, { quoted: msg });
      await sock.sendMessage(jid, { text: `✅ Téléchargé avec succès\n\n🎵 *${title || 'Audio'}*` }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(jid, { text: `❌ Échec du téléchargement audio : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
