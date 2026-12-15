const { download, friendlyError } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

// Liens acceptés : facebook.com, fb.watch, m.facebook.com, fb.com …
const FB_LINK = /^https?:\/\/(?:[\w-]+\.)?(?:facebook\.com|fb\.watch|fb\.com)\//i;

module.exports = {
  name: 'facebook',
  aliases: ['fb'],
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    const url = (args[0] || '').trim();

    if (!url || !FB_LINK.test(url)) {
      await sock.sendMessage(chatJid, {
        text: '📘 Collez un lien Facebook après *.facebook*.\n\nExemple : .facebook https://www.facebook.com/share/v/xxxx/',
      }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, chatJid, msg);
    try {
      // Téléchargement direct avec yt-dlp (plus aucune API externe)
      const { buffer, title } = await download(url);
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(chatJid, { video: buffer, caption: title || '📘 Facebook', mimetype: 'video/mp4' }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(chatJid, { text: `❌ Impossible de récupérer cette vidéo Facebook : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
