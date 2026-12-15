const { download, friendlyError, target } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

module.exports = {
  name: 'play',
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    const query = args.join(' ').trim();

    if (!query) {
      await sock.sendMessage(chatJid, { text: '🎵 Écrivez le nom de la chanson/vidéo après *.play*.\n\nExemple : .play Tiakola Georgio' }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, chatJid, msg);
    try {
      const { buffer, title } = await download(target(query), { audioOnly: true });
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(chatJid, {
        audio: buffer,
        mimetype: 'audio/mpeg',
        fileName: `${title || 'audio'}.mp3`,
      }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(chatJid, { text: `❌ Échec : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
