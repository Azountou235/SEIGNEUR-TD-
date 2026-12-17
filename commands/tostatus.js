// tostatus.js — publie texte/image/vidéo/audio sur TON statut WhatsApp.
// Le statut est envoyé avec une statusJidList (sans elle, WhatsApp ne
// l'affiche à personne).
// Audio -> vidéo qui imite un vocal de statut WhatsApp (durée complète, sans limite).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadContentFromMessage } = require('@nyxcore/nyxcoresocket');
const { isOwner } = require('../utils/isOwner');
const settingsStore = require('../utils/settingsStore');
const statusLog = require('../utils/statusLog');
const { voiceStatusVideo } = require('../utils/voiceStatusVideo');

const execFileAsync = promisify(execFile);

// ───────────── Utilitaires ─────────────

// Déballe viewOnce / ephemeral / documentWithCaption.
function unwrapMessage(raw) {
  if (!raw) return null;
  let message = raw;
  for (let i = 0; i < 5; i++) {
    const next = message.ephemeralMessage?.message
      || message.viewOnceMessageV2Extension?.message
      || message.viewOnceMessageV2?.message
      || message.viewOnceMessage?.message
      || message.documentWithCaptionMessage?.message;
    if (!next) break;
    message = next;
  }
  return message;
}

async function streamToBuffer(mediaObj, type) {
  const stream = await downloadContentFromMessage(mediaObj, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const formatTime = (s) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

// Liste des destinataires du statut :
// 1) les numéros définis avec .setstatusviewers (s'il y en a) ;
// 2) sinon les contacts connus du socket (sock.store) ;
// 3) sinon tous les membres des groupes où le bot est présent.
// Le numéro du bot est toujours ajouté.
async function getStatusJidList(sock) {
  const set = new Set();
  const add = (id) => {
    if (!id || typeof id !== 'string') return;
    if (id.endsWith('@s.whatsapp.net')) set.add(id.replace(/:\d+@/, '@'));
  };

  const viewers = settingsStore.get('statusViewers', []);
  if (viewers.length) {
    viewers.forEach((n) => add(`${String(n).replace(/\D/g, '')}@s.whatsapp.net`));
  } else {
    const contacts = sock.store?.contacts;
    if (contacts) {
      Object.values(contacts).forEach((c) => add(c?.phoneNumber || c?.id));
    }
    if (set.size === 0) {
      try {
        const groups = await sock.groupFetchAllParticipating();
        Object.values(groups || {}).forEach((g) => {
          (g.participants || []).forEach((p) => add(p.phoneNumber || p.id));
        });
      } catch { /* on retombe sur le numéro du bot seul */ }
    }
  }

  add(sock.user?.id);
  return [...set];
}

module.exports = {
  name: 'tostatus',
  description: 'Publie texte/image/vidéo/audio sur ton statut.',
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatJid, { text }, { quoted: msg });

    if (!isOwner(msg)) return reply('🚫 Seul le owner peut publier sur le statut.');

    const statusText = args.join(' ').trim();
    const own = unwrapMessage(msg.message);
    const quoted = unwrapMessage(msg.message?.extendedTextMessage?.contextInfo?.quotedMessage);

    const image = own?.imageMessage || quoted?.imageMessage;
    const video = own?.videoMessage || quoted?.videoMessage;
    const audio = own?.audioMessage || quoted?.audioMessage;
    const quotedText = quoted?.conversation || quoted?.extendedTextMessage?.text;

    if (!image && !video && !audio && !statusText && !quotedText) {
      return reply(
        '📤 Utilisation de *.tostatus* :\n\n' +
        '📝 Texte : *.tostatus Mon texte*\n' +
        '🖼️ Image : réponds à une image\n' +
        '🎬 Vidéo : réponds à une vidéo\n' +
        '🎙️ Audio / vocal : réponds à un audio (converti en vidéo)'
      );
    }

    await sock.sendMessage(chatJid, { react: { text: '⏳', key: msg.key } });

    try {
      const statusJidList = await getStatusJidList(sock);
      if (statusJidList.length === 0) {
        throw new Error('Aucun destinataire trouvé. Ajoutes-en avec .setstatusviewers <numéros>.');
      }

      let content, label;

      if (image) {
        const buffer = await streamToBuffer(image, 'image');
        if (!buffer.length) throw new Error('Média introuvable — transfère-le à nouveau et réessaie.');
        content = { image: buffer, caption: statusText || image.caption || '' };
        label = '🖼️ Image';
      } else if (video) {
        const buffer = await streamToBuffer(video, 'video');
        if (!buffer.length) throw new Error('Média introuvable — transfère-le à nouveau et réessaie.');
        content = { video: buffer, mimetype: 'video/mp4', caption: statusText || video.caption || '' };
        label = '🎬 Vidéo';
      } else if (audio) {
        const audioBuffer = await streamToBuffer(audio, 'audio');
        if (!audioBuffer.length) throw new Error('Média introuvable — transfère-le à nouveau et réessaie.');

        const secs = Number(audio.seconds) || 0;
        if (secs > 120) {
          await reply(`🎞️ Conversion en cours (audio de ${formatTime(secs)})… cela peut prendre quelques minutes.`);
        }

        const videoBuffer = await voiceStatusVideo(sock, audioBuffer);
        content = {
          video: videoBuffer,
          mimetype: 'video/mp4',
          caption: statusText || audio.caption || '',
        };
        label = audio.ptt ? '🎙️ Note vocale (convertie en vidéo)' : '🔊 Audio (converti en vidéo)';
      } else {
        content = { text: statusText || quotedText, backgroundColor: '#000000', font: 0 };
        label = '📝 Texte';
      }

      const sent = await sock.sendMessage('status@broadcast', content, { statusJidList });

      // On garde la clé du statut pour pouvoir le supprimer avec .delstatus.
      if (sent?.key?.id) {
        const preview = String(content.caption || content.text || '').replace(/\s+/g, ' ').trim().slice(0, 30);
        statusLog.add({
          key: { remoteJid: 'status@broadcast', fromMe: true, id: sent.key.id },
          statusJidList,
          label,
          preview,
        });
      } else {
        console.warn('[TOSTATUS] Clé du statut introuvable : suppression impossible avec .delstatus');
      }

      await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } });
      await reply(`✅ Statut ${label} publié, visible par ${statusJidList.length} contact(s).`);
    } catch (e) {
      console.error('[TOSTATUS ERROR]', e);
      await sock.sendMessage(chatJid, { react: { text: '❌', key: msg.key } });
      await reply(`❌ Erreur : ${e.message}`);
    }
  },
};
