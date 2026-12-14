const { download, friendlyError } = require('../utils/ytdlp');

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

    const react = (e) => sock.sendMessage(chatJid, { react: { text: e, key: msg.key } }).catch(() => {});
    await react('⏳');

    try {
      // Téléchargement direct avec yt-dlp (plus aucune API externe)
      const { buffer, title } = await download(url);
      await sock.sendMessage(chatJid, { video: buffer, caption: title || '📘 Facebook', mimetype: 'video/mp4' }, { quoted: msg });
      await react('✅');
    } catch (e) {
      await react('❌');
      await sock.sendMessage(chatJid, { text: `❌ Impossible de récupérer cette vidéo Facebook : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
