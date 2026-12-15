const { download, friendlyError, target } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

module.exports = {
  name: 'ytmp4',
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    const query = args.join(' ').trim();

    if (!query) {
      await sock.sendMessage(chatJid, { text: '🎬 Écrivez le nom de la vidéo (ou collez un lien YouTube) après *.ytmp4*.' }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, chatJid, msg);
    try {
      const { buffer, title, author } = await download(target(query));
      const caption = `🎬 *${title || 'YouTube'}*${author ? `\n👤 ${author}` : ''}`;
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(chatJid, { video: buffer, caption, mimetype: 'video/mp4' }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(chatJid, { text: `❌ Impossible de récupérer cette vidéo : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
