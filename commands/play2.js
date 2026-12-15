// .play2 — audio YouTube (même méthode que .play, sans API externe)
const { download, friendlyError, target } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

module.exports = {
  name: 'play2',
  aliases: ['yta2'],
  description: "Télécharge l'audio YouTube. Usage : .play2 <titre ou lien>",
  execute: async (sock, msg, args) => {
    const jid = msg.key.remoteJid;
    const query = args.join(' ').trim();
    if (!query) {
      await sock.sendMessage(jid, { text: '🎧 Indique un titre ou un lien YouTube !\nEx : .play2 Blinding Lights' }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, jid, msg);
    try {
      const { buffer, title } = await download(target(query), { audioOnly: true });
      const fileName = `${(title || 'audio').replace(/[\\/:*?"<>|]/g, '').trim() || 'audio'}.mp3`;
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mpeg', fileName }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(jid, { text: `❌ Échec du téléchargement : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
