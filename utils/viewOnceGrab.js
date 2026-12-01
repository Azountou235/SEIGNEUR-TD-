const { jidNormalizedUser } = require('@whiskeysockets/baileys');
const viewOnceCache = require('./viewOnceCache');
const { getBuffer, hasSource } = require('./mediaBuffer');
const { isQuotedShielded } = require('./superAdminShield');

/**
 * Envoie en privé au owner un média à vue unique déjà caché dans
 * viewOnceCache (utilisé par le mode .auto — dès l'arrivée du message,
 * sans avoir besoin d'une réponse manuelle).
 */
async function sendCachedViewOnce(sock, cached) {
  const { message, type, senderJid, remoteJid } = cached;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  if (!ownerJid || !message) return false;

  const senderTag = senderJid ? `@${senderJid.split('@')[0]}` : 'quelqu\'un';
  const media = message[`${type}Message`] || message;

  if (type === 'image') {
    const buffer = await getBuffer(sock, cached, 'image', media);
    await sock.sendMessage(ownerJid, {
      image: buffer,
      caption: `👁️ Photo à vue unique (auto), envoyée par ${senderTag} dans ${remoteJid}${media.caption ? '\n\n' + media.caption : ''}`,
      mentions: senderJid ? [senderJid] : [],
    });
  } else if (type === 'video') {
    const buffer = await getBuffer(sock, cached, 'video', media);
    await sock.sendMessage(ownerJid, {
      video: buffer,
      caption: `👁️ Vidéo à vue unique (auto), envoyée par ${senderTag} dans ${remoteJid}${media.caption ? '\n\n' + media.caption : ''}`,
      mentions: senderJid ? [senderJid] : [],
    });
  } else if (type === 'audio') {
    const buffer = await getBuffer(sock, cached, 'audio', media);
    await sock.sendMessage(ownerJid, {
      audio: buffer,
      mimetype: media.mimetype || 'audio/ogg; codecs=opus',
      ptt: true,
      caption: `🎙️ Note vocale à vue unique (auto), envoyée par ${senderTag} dans ${remoteJid}`,
      mentions: senderJid ? [senderJid] : [],
    });
  } else {
    return false;
  }
  return true;
}

async function grabViewOnce(sock, msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  const quotedMsg = ctx?.quotedMessage;
  if (!quotedMsg) return false;

  // 🛡️ Les vues uniques d'un super admin ne sont pas récupérables par les autres sessions.
  if (isQuotedShielded(sock, msg)) return false;

  // Cache d'abord (média téléchargé à l'arrivée), citation en repli.
  const cachedVO = ctx?.stanzaId ? viewOnceCache.get(ctx.stanzaId) : null;
  const unwrapped = cachedVO?.message
    || quotedMsg.viewOnceMessageV2?.message
    || quotedMsg.viewOnceMessageV2Extension?.message
    || quotedMsg.viewOnceMessage?.message
    || quotedMsg;
  const voImage = unwrapped?.imageMessage || null;
  const voVideo = unwrapped?.videoMessage || null;
  const voVoice = unwrapped?.audioMessage || null;

  if (!cachedVO && !hasSource(voImage || voVideo || voVoice)) return false;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  const quotedSenderJid = ctx?.participant;
  const senderTag = quotedSenderJid ? `@${quotedSenderJid.split('@')[0]}` : 'quelqu\'un';

  if (!ownerJid || (!voImage && !voVideo && !voVoice)) return false;

  if (voImage) {
    const buffer = await getBuffer(sock, cachedVO, 'image', voImage);
    await sock.sendMessage(ownerJid, {
      image: buffer,
      caption: `👁️ Photo à vue unique récupérée, envoyée par ${senderTag} dans ${msg.key.remoteJid}${voImage.caption ? '\n\n' + voImage.caption : ''}`,
      mentions: quotedSenderJid ? [quotedSenderJid] : [],
    });
  } else if (voVideo) {
    const buffer = await getBuffer(sock, cachedVO, 'video', voVideo);
    await sock.sendMessage(ownerJid, {
      video: buffer,
      caption: `👁️ Vidéo à vue unique récupérée, envoyée par ${senderTag} dans ${msg.key.remoteJid}${voVideo.caption ? '\n\n' + voVideo.caption : ''}`,
      mentions: quotedSenderJid ? [quotedSenderJid] : [],
    });
  } else if (voVoice) {
    const buffer = await getBuffer(sock, cachedVO, 'audio', voVoice);
    await sock.sendMessage(ownerJid, {
      audio: buffer,
      mimetype: voVoice.mimetype || 'audio/ogg; codecs=opus',
      ptt: true,
      caption: `🎙️ Note vocale à vue unique récupérée, envoyée par ${senderTag} dans ${msg.key.remoteJid}`,
      mentions: quotedSenderJid ? [quotedSenderJid] : [],
    });
  }
  return true;
}

module.exports = { grabViewOnce, sendCachedViewOnce };
