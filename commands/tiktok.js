const { download, friendlyError } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

module.exports = {
  name: 'tiktok',
  aliases: ['tt'],
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    const url = (args[0] || '').trim();

    if (!url || !/^https?:\/\/(?:[\w-]+\.)?tiktok\.com\//i.test(url)) {
      await sock.sendMessage(chatJid, {
        text: '🎵 Collez un lien TikTok après *.tiktok*.\n\nExemple : .tiktok https://vt.tiktok.com/xxxxx/',
      }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, chatJid, msg);
    try {
      const { buffer, title, author } = await download(url);
      const caption = `🎵 *TikTok*${author ? `\n👤 ${author}` : ''}${title && title !== '-' ? `\n📝 ${title}` : ''}`;
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(chatJid, { video: buffer, caption, mimetype: 'video/mp4' }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(chatJid, { text: `❌ Impossible de récupérer cette vidéo TikTok : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
