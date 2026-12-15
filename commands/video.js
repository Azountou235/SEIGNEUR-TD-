// .video — téléchargement d'une vidéo YouTube (MP4, limité à 100 Mo), sans API externe
const { download, friendlyError, target } = require('../utils/ytdlp');
const { startProgress } = require('../utils/dhikrProgress');

module.exports = {
  name: 'video',
  aliases: ['ytv', 'ytmp4'],
  description: 'Télécharge une vidéo YouTube (MP4). Usage : .video <titre ou lien>',
  execute: async (sock, msg, args) => {
    const jid = msg.key.remoteJid;
    const query = args.join(' ').trim();
    if (!query) {
      await sock.sendMessage(jid, { text: '🎬 Indique un titre ou un lien YouTube !\nEx : `.video Blinding Lights`' }, { quoted: msg });
      return;
    }

    // Invocation + décompte 1, 2, 3 pendant le téléchargement
    const progress = startProgress(sock, jid, msg);
    try {
      const { buffer, title } = await download(target(query), { maxFilesize: '100M', timeoutMs: 300000 });
      const fileName = `${(title || 'video').replace(/[\\/:*?"<>|]/g, '').trim() || 'video'}.mp4`;
      await progress.ready(); // « Prêt 🎊🎉 »
      await sock.sendMessage(jid, { video: buffer, mimetype: 'video/mp4', fileName, caption: `🎬 *${title || 'YouTube'}*` }, { quoted: msg });
    } catch (e) {
      await progress.fail();
      await sock.sendMessage(jid, { text: `❌ Téléchargement impossible : ${friendlyError(e)}` }, { quoted: msg });
    }
  },
};
