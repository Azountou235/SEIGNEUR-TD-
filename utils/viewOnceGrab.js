const { jidNormalizedUser } = require('@whiskeysockets/baileys');
const { isQuotedShielded } = require('./superAdminShield');
const { recover, buildPayload, bufferFromCached } = require('./viewOnceRecover');

/**
 * Envoie en privé au owner un média à vue unique déjà capturé dans
 * viewOnceCache (utilisé par le mode .auto — dès l'arrivée du message,
 * sans avoir besoin d'une réponse manuelle).
 */
async function sendCachedViewOnce(sock, cached) {
  const { message, type, senderJid, remoteJid } = cached;
  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  if (!ownerJid || !message) return false;

  const buffer = await bufferFromCached(sock, cached);
  if (!buffer) return false;

  const senderTag = senderJid ? `@${senderJid.split('@')[0]}` : 'quelqu\'un';
  const node = message[`${type}Message`] || {};
  const labels = { image: '👁️ Photo', video: '👁️ Vidéo', audio: '🎙️ Note vocale' };
  if (!labels[type]) return false;

  const caption = `${labels[type]} à vue unique (auto), envoyée par ${senderTag} dans ${remoteJid}${node.caption ? '\n\n' + node.caption : ''}`;
  await sock.sendMessage(ownerJid, { ...buildPayload(type, buffer, node, caption), mentions: senderJid ? [senderJid] : [] });
  return true;
}

/** .cool : récupère la vue unique citée et l'envoie en privé au owner. */
async function grabViewOnce(sock, msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  if (!ctx?.quotedMessage) return false;

  // 🛡️ Les vues uniques d'un super admin ne sont pas récupérables par les autres sessions.
  if (isQuotedShielded(sock, msg)) return false;

  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
  if (!ownerJid) return false;

  // Même logique de récupération que .adjib (utils/viewOnceRecover.js)
  const res = await recover(sock, msg);
  if (!res.ok) {
    if (res.error === 'usage' || res.error === 'nomedia') return false;
    await sock.sendMessage(msg.key.remoteJid, { text: `❌ Impossible de récupérer ce média (expiré ou déjà ouvert).${res.debug ? `\n\n🔎 Debug : ${res.debug}` : ''}` }, { quoted: msg });
    return true;
  }

  const quotedSenderJid = ctx.participant;
  const senderTag = quotedSenderJid ? `@${quotedSenderJid.split('@')[0]}` : 'quelqu\'un';
  const labels = { image: '👁️ Photo', video: '👁️ Vidéo', audio: '🎙️ Note vocale' };
  const caption = `${labels[res.kind]} à vue unique récupérée, envoyée par ${senderTag} dans ${msg.key.remoteJid}${res.node.caption ? '\n\n' + res.node.caption : ''}`;
  await sock.sendMessage(ownerJid, { ...buildPayload(res.kind, res.buffer, res.node, caption), mentions: quotedSenderJid ? [quotedSenderJid] : [] });
  return true;
}

module.exports = { grabViewOnce, sendCachedViewOnce };
