const { download, friendlyError, target } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

module.exports = {
  name: 'ytmp3',
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    const query = args.join(' ').trim();

    if (!query) {
      await sock.sendMessage(chatJid, { text: '🎵 Écrivez le nom de la musique (ou collez un lien YouTube) après *.ytmp3*.' }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, chatJid, msg);
    try {
      // Lien direct, ou recherche YouTube (premier résultat)
      const { buffer, title, author } = await download(target(query), { audioOnly: true });
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(chatJid, {
        audio: buffer,
        mimetype: 'audio/mpeg',
        fileName: `${title || 'audio'}.mp3`,
      }, { quoted: msg });
      await sock.sendMessage(chatJid, { text: `🎵 *${title || 'YouTube'}*${author ? `\n👤 ${author}` : ''}` }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(chatJid, { text: `❌ Impossible de récupérer cette musique : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
