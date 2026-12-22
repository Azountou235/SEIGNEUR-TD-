const { proto } = require('@whiskeysockets/baileys');
const mediaBuffer = require('../utils/mediaBuffer');
const config = require('../config/config');
const logger = require('../utils/logger');
const settingsStore = require('../utils/settingsStore');
const groupSettingsStore = require('../utils/groupSettingsStore');
const superAdminShield = require('../utils/superAdminShield');

// Détecte une mention de groupe dans un statut ("groupStatusMention").
// Tolère les variantes de nom (V2...), les messages enveloppés
// (éphémère / vue unique) et le type protocolMessage STATUS_MENTION_MESSAGE.
const STATUS_MENTION_PROTO_TYPE = proto?.Message?.ProtocolMessage?.Type?.STATUS_MENTION_MESSAGE;

function isGroupStatusMention(message) {
  if (!message || typeof message !== 'object') return false;

  const candidates = [
    message,
    message.ephemeralMessage?.message,
    message.viewOnceMessage?.message,
    message.viewOnceMessageV2?.message,
    message.documentWithCaptionMessage?.message,
  ];

  for (const m of candidates) {
    if (!m || typeof m !== 'object') continue;
    if (Object.keys(m).some((k) => /^groupStatusMention/i.test(k))) return true;
    if (
      STATUS_MENTION_PROTO_TYPE !== undefined &&
      m.protocolMessage?.type === STATUS_MENTION_PROTO_TYPE
    ) {
      return true;
    }
  }
  return false;
}

// Statuts de groupe (.antigroupstatus) : détection et modération dans utils/antiGroupStatus.js.
// Import sûr : si le fichier manque sur le panel, le bot démarre quand même (sans cette protection).
let antiGroupStatus;
try {
  antiGroupStatus = require('../utils/antiGroupStatus');
} catch (error) {
  logger.warn(`[messages] utils/antiGroupStatus.js non chargé (${String(error.message).split('\n')[0].slice(0, 100)}) : .antigroupstatus désactivé.`);
  antiGroupStatus = { isGroupStatusPost: () => false, handle: async () => 0 };
}
const { isGroupStatusPost } = antiGroupStatus;

// Retire les enveloppes (message éphémère, vue unique, légende de document, message édité)
// pour retrouver le vrai contenu — même logique que .adjib. Sans ça, les messages reçus
// dans un chat à messages temporaires n'étaient jamais mis en cache (donc jamais récupérés).
function unwrapContent(msg) {
  let cur = msg;
  for (let i = 0; i < 8 && cur; i++) {
    const inner = cur.viewOnceMessageV2?.message
      || cur.viewOnceMessageV2Extension?.message
      || cur.viewOnceMessage?.message
      || cur.ephemeralMessage?.message
      || cur.documentWithCaptionMessage?.message
      || cur.editedMessage?.message;
    if (!inner) break;
    cur = inner;
  }
  return cur || null;
}

function extractMessageText(message) {
  if (!message) return '';

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    ''
  );
}

// Renvoie "Nom du groupe (id@g.us)" pour un groupe, ou le JID tel quel pour
// un DM. Utilisé pour que les notifications antidelete/antiedit indiquent
// clairement DANS QUEL GROUPE le message a été supprimé/modifié, au lieu de
// juste afficher l'identifiant technique illisible.
async function getLocationLabel(sock, chatJid) {
  if (!chatJid || !chatJid.endsWith('@g.us')) return chatJid;
  try {
    const metadata = await sock.groupMetadata(chatJid);
    return `${metadata.subject} (${chatJid})`;
  } catch (e) {
    return chatJid;
  }
}

async function enforceMediaRestriction(sock, msg, settingName, label) {
  const groupSettingsStore = require('../utils/groupSettingsStore');
  const chatJid = msg.key.remoteJid;
  if (!chatJid.endsWith('@g.us')) return false;

  const mode = groupSettingsStore.get(chatJid, settingName, 'off');
  if (mode === 'off') return false;

  const { isOwner } = require('../utils/isOwner');
  const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');
  const senderJid = msg.key.participant || chatJid;

  if (isOwner(msg)) return false;

  const metadata = await sock.groupMetadata(chatJid);
  if (isSenderAdmin(metadata, senderJid)) return false;
  if (!isBotAdmin(sock, metadata)) {
    logger.warn(`[${settingName}] le bot n'est pas admin du groupe ${metadata.subject || chatJid} : suppression impossible.`);
    return false;
  }

  try {
    await sock.sendMessage(chatJid, { delete: msg.key });
  } catch (e) {
    logger.error(`[${settingName}] Failed to delete message: ${e.message}`);
  }

  if (mode === 'kick') {
    try {
      await sock.groupParticipantsUpdate(chatJid, [senderJid], 'remove');
      await sock.sendMessage(chatJid, { text: `${label} @${senderJid.split('@')[0]} expulsé.`, mentions: [senderJid] });
    } catch (e) {
      logger.error(`[${settingName}] Failed to kick: ${e.message}`);
    }
  } else if (mode === 'warn') {
    const { addWarning, resetWarnings } = require('../utils/warnings');
    const count = addWarning(chatJid, senderJid);
    if (count >= 3) {
      resetWarnings(chatJid, senderJid);
      try {
        await sock.groupParticipantsUpdate(chatJid, [senderJid], 'remove');
        await sock.sendMessage(chatJid, { text: `${label} @${senderJid.split('@')[0]} expulsé après 3 avertissements.`, mentions: [senderJid] });
      } catch (e) {
        logger.error(`[${settingName}] Failed to kick after warnings: ${e.message}`);
      }
    } else {
      await sock.sendMessage(chatJid, {
        text: `${label} supprimé.\n*Utilisateur :* @${senderJid.split('@')[0]}\n*Avertissement :* ${count}\n*Restant :* ${3 - count}`,
        mentions: [senderJid],
      });
    }
  }

  return true;
}

// 🔎 Diagnostic (sans contenu privé) : affiche la STRUCTURE des messages liés aux
// vues uniques / modifications / messages en attente, pour savoir ce que WhatsApp
// envoie vraiment à ce bot. Désactivable avec DEBUG_MSG=0.
const DEBUG_MSG = process.env.DEBUG_MSG !== '0';
function findDeep(obj, name, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  if (obj[name] && typeof obj[name] === 'object') return obj[name];
  for (const k of Object.keys(obj)) {
    const r = findDeep(obj[k], name, depth + 1);
    if (r) return r;
  }
  return null;
}
function debugUpsert(type, messages) {
  if (!DEBUG_MSG) return;
  // Types de messages "ordinaires" : pas besoin de les afficher.
  const COMMON = new Set(['conversation', 'extendedTextMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'stickerMessage', 'pollUpdateMessage']);
  for (const m of messages || []) {
    const who = String(m?.key?.remoteJid || '').split('@')[0];
    if (!m?.message) {
      if (m?.messageStubType) {
        logger.info(`[debug] upsert(${type}) ${who} SANS contenu — stubType=${m.messageStubType} params=${JSON.stringify(m.messageStubParameters || [])}`);
      }
      continue;
    }
    const topKeys = Object.keys(m.message);
    const deepFlat = JSON.stringify(m.message, (k, v) => (typeof v === 'string' && v.length > 40 ? '…' : v)).slice(0, 4000);
    const isInteresting = /viewOnce|protocolMessage|editedMessage|placeholder/i.test(deepFlat)
      || topKeys.some((k) => !COMMON.has(k));
    if (!isInteresting) continue;
    const media = findDeep(m.message, 'imageMessage') || findDeep(m.message, 'videoMessage') || findDeep(m.message, 'audioMessage');
    logger.info(`[debug] upsert(${type}) ${who} fromMe=${!!m.key.fromMe} keys=${topKeys.join(',')} media=${media ? `url:${!!media.url} directPath:${!!media.directPath} mediaKey:${!!media.mediaKey} viewOnce:${media.viewOnce}` : 'aucun'} protocolType=${m.message.protocolMessage?.type ?? '-'}`);
  }
}

// 🔠 Texte en gras Unicode (𝗔𝗕𝗖 / 𝗮𝗯𝗰), utilisé par les modèles d'alerte antiedit / antidelete.
function gras(str) {
  return [...String(str)].map((ch) => {
    if (ch >= 'A' && ch <= 'Z') return String.fromCodePoint(0x1D5D4 + ch.charCodeAt(0) - 65);
    if (ch >= 'a' && ch <= 'z') return String.fromCodePoint(0x1D5EE + ch.charCodeAt(0) - 97);
    if (ch === 'é') return String.fromCodePoint(0x1D5F2) + '\u0301';
    return ch;
  }).join('');
}

// Modèle d'alerte « message modifié ».
function alerteModification(senderTag) {
  return `👀 *𝗢𝗡 𝗔 𝗩𝗨 𝗖̧𝗔 !* 👀\n┌──────────────────────\n│ 🎭 *𝗦𝘂𝘀𝗽𝗲𝗰𝘁* : ${senderTag}\n│ 🔄 *𝗠𝗼𝘃𝗲*    : 𝗖𝗵𝗮𝗻𝗴𝗲𝗺𝗲𝗻𝘁  𝗱'𝗮𝘃𝗶𝘀\n│ 🛡️ *𝗚𝗮𝗿𝗱𝗶𝗲𝗻* : 𝗧𝗢𝗨𝗠𝗔𝗜̈ 𝗠𝗗\n└──────────────────────`;
}
const BLOC_AVANT = '❌ *𝗜𝗹 𝗮𝘃𝗮𝗶𝘁  𝗱𝗶𝘁 :*';
const BLOC_APRES = "✅ *𝗙𝗶𝗻𝗮𝗹𝗲𝗺𝗲𝗻𝘁 𝗰'𝗲𝘀𝘁 :*";

// Modèle d'alerte « message supprimé ». `piece` = Texte, Image, Vidéo, Audio, Vocal, Sticker.
function alerteSuppression(senderTag, piece) {
  return `🚨 *𝗗𝗢𝗦𝗦𝗜𝗘𝗥 𝗖𝗟𝗔𝗦𝗦𝗘́  — 𝗘𝗙𝗙𝗔𝗖𝗘𝗠𝗘𝗡𝗧* 🚨\n┌──────────────────────\n│ 🔍 *𝗜𝗻𝗱𝗶𝘃𝗶𝗱𝘂* : ${senderTag}\n│ 📂 *𝗣𝗶𝗲̀𝗰𝗲*    : ${gras(piece)}\n│ 👮 *𝗨𝗻𝗶𝘁𝗲́*    : 𝗧𝗢𝗨𝗠𝗔𝗜̈ 𝗠𝗗\n└──────────────────────`;
}

// ✏️ Anti-édit. Appelé par les DEUX chemins : `messages.upsert` (protocolMessage
// d'édition) et `messages.update` (c'est par là que les versions récentes de
// Baileys signalent une modification). Un anti-doublon évite la double alerte.
const seenEdits = new Map(); // `${session}|${id}|${texte}` -> timestamp

async function processEdit(sock, msg, originalKey, editedMessage) {
  const newText = extractMessageText(editedMessage);
  if (!originalKey?.id) return;

  const dedupeKey = `${sock.user?.id || ''}|${originalKey.id}|${newText}`;
  if (seenEdits.has(dedupeKey)) return;
  seenEdits.set(dedupeKey, Date.now());
  if (seenEdits.size > 500) seenEdits.delete(seenEdits.keys().next().value);

    if (settingsStore.get('antiedit', false)) {
      const { jidNormalizedUser } = require('@whiskeysockets/baileys');
      const messageCache = require('../utils/messageCache');
      const cached = superAdminShield.isMarkedShielded(originalKey?.id)
        ? null
        : messageCache.get(msg.key.remoteJid, originalKey?.id);
      logger.info(`[antiedit] modification reçue (${originalKey.id}) — antiedit on — message en cache : ${cached ? 'oui' : 'non'}`);

      const dest = settingsStore.get('antieditDest', 'p');
      const targetJid = dest === 'g'
        ? msg.key.remoteJid
        : (sock.user?.id ? jidNormalizedUser(sock.user.id) : msg.key.remoteJid);

      if (cached && newText) {
        try {
          const senderTag = cached.senderJid ? `@${cached.senderJid.split('@')[0]}` : 'inconnu';
          const header = alerteModification(senderTag);
          const locationLine = dest === 'p' ? `\n📍 ${await getLocationLabel(sock, msg.key.remoteJid)}` : '';
          const mentions = cached.senderJid ? [cached.senderJid] : [];
          const diff = `\n\n${BLOC_AVANT}\n ${cached.text}\n\n${BLOC_APRES}\n ${newText}`;

          if (cached.type === 'image' || cached.type === 'video') {
            const buffer = await mediaBuffer.getBuffer(sock, cached, cached.type, cached.rawMessage[`${cached.type}Message`]);
            const payload = cached.type === 'image' ? { image: buffer } : { video: buffer };
            await sock.sendMessage(targetJid, {
              ...payload,
              caption: `${header}${locationLine}${diff}`,
              mentions,
            });
          } else {
            await sock.sendMessage(targetJid, {
              text: `${header}${locationLine}${diff}`,
              mentions,
            });
          }
        } catch (e) {
          logger.error(`[antiedit] Failed to send edit notice: ${e.message}`);
        }

        // Nourrit l'antibot : une modification très rapide (< 3s)
        // après l'envoi original est un signe de comportement de bot.
        if (msg.key.remoteJid.endsWith('@g.us') && settingsStore.get('antibot', false)) {
          try {
            const { isOwner } = require('../utils/isOwner');
            const senderJid = cached.senderJid;
            const senderNumber = senderJid ? senderJid.split('@')[0].split(':')[0] : null;
            if (senderJid && !isOwner(msg) && !config.reactNumbers.includes(senderNumber)) {
              const botDetector = require('../utils/botDetector');
              const editDelay = Date.now() - (cached.timestamp || Date.now());
              const { strikes, flaggedFast } = botDetector.registerEdit(msg.key.remoteJid, senderJid, editDelay);
              if (flaggedFast) {
                const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');
                const metadata = await sock.groupMetadata(msg.key.remoteJid);
                if (!isSenderAdmin(metadata, senderJid) && isBotAdmin(sock, metadata)) {
                  if (strikes >= botDetector.STRIKES_TO_KICK) {
                    await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                    await sock.sendMessage(msg.key.remoteJid, {
                      text: `🤖 Comportement de bot détecté chez @${senderNumber} (modifications trop rapides), expulsé.`,
                      mentions: [senderJid],
                    });
                    botDetector.reset(msg.key.remoteJid, senderJid);
                  } else {
                    await sock.sendMessage(msg.key.remoteJid, {
                      text: `⚠️ *Antibot* — @${senderNumber} a modifié son message en moins de 3s.\n*Avertissement :* ${strikes}/${botDetector.STRIKES_TO_KICK}`,
                      mentions: [senderJid],
                    });
                  }
                }
              }
            }
          } catch (e) {
            logger.error(`[antibot edit-check] ${e.message}`);
          }
        }
      }
    }

  // Garde le cache à jour : une 2e modification affichera la 1re version modifiée comme "Avant".
  try {
    const messageCache = require('../utils/messageCache');
    const c = messageCache.get(msg.key.remoteJid, originalKey.id);
    if (c && newText) c.text = newText;
  } catch (e) { /* cache indisponible : sans importance */ }
}

// 🗑️ Anti-suppression. Appelé par les DEUX chemins : `messages.upsert` (protocolMessage
// REVOKE) et `messages.update` (Baileys 7 y signale aussi la suppression : message=null +
// stub REVOKE). Un anti-doublon évite la double alerte.
const seenRevokes = new Map(); // `${session}|${id}` -> timestamp

async function processRevoke(sock, msg, originalKey) {
  if (!originalKey?.id) return;
  const dedupeKey = `${sock.user?.id || ''}|${originalKey.id}`;
  if (seenRevokes.has(dedupeKey)) return;
  seenRevokes.set(dedupeKey, Date.now());
  if (seenRevokes.size > 500) seenRevokes.delete(seenRevokes.keys().next().value);

  const enabled = settingsStore.get('antidelete', false);
  const { jidNormalizedUser } = require('@whiskeysockets/baileys');
  const messageCache = require('../utils/messageCache');
  const cached = superAdminShield.isMarkedShielded(originalKey.id)
    ? null
    : messageCache.get(msg.key.remoteJid, originalKey.id);
  // Trace visible dans la console : dit tout de suite pourquoi rien n'est renvoyé.
  logger.info(`[antidelete] suppression reçue (${originalKey.id}) — antidelete ${enabled ? 'on' : 'off'} — message en cache : ${cached ? 'oui' : 'non'}`);
  if (!enabled) return;

  const dest = settingsStore.get('antideleteDest', 'p');
  const targetJid = dest === 'g'
    ? msg.key.remoteJid
    : (sock.user?.id ? jidNormalizedUser(sock.user.id) : msg.key.remoteJid);

  if (cached) {
    try {
      const senderTag = cached.senderJid ? `@${cached.senderJid.split('@')[0]}` : 'inconnu';
      const TYPE_LABELS = { text: 'Texte', image: 'Image', video: 'Vidéo', audio: cached.ptt ? 'Vocal' : 'Audio', sticker: 'Sticker' };
      const typeLabel = TYPE_LABELS[cached.type] || cached.type;
      const header = alerteSuppression(senderTag, typeLabel);
      const locationLine = dest === 'p' ? `\n📍 ${await getLocationLabel(sock, msg.key.remoteJid)}` : '';
      const mentions = cached.senderJid ? [cached.senderJid] : [];

      if (cached.type === 'text') {
        await sock.sendMessage(targetJid, {
          text: `${header}${locationLine}\n\n${cached.text}`,
          mentions,
        });
      } else if (cached.type === 'image' || cached.type === 'video') {
        const buffer = await mediaBuffer.getBuffer(sock, cached, cached.type, cached.rawMessage[`${cached.type}Message`]);
        const payload = cached.type === 'image' ? { image: buffer } : { video: buffer };
        await sock.sendMessage(targetJid, {
          ...payload,
          caption: `${header}${locationLine}${cached.text ? '\n\n' + cached.text : ''}`,
          mentions,
        });
      } else if (cached.type === 'audio') {
        await sock.sendMessage(targetJid, { text: `${header}${locationLine}`, mentions });
        const buffer = await mediaBuffer.getBuffer(sock, cached, 'audio', cached.rawMessage.audioMessage);
        await sock.sendMessage(targetJid, {
          audio: buffer,
          ptt: cached.ptt,
          mimetype: cached.rawMessage.audioMessage?.mimetype || 'audio/ogg; codecs=opus',
        });
      } else if (cached.type === 'sticker') {
        await sock.sendMessage(targetJid, { text: `${header}${locationLine}`, mentions });
        const buffer = await mediaBuffer.getBuffer(sock, cached, 'sticker', cached.rawMessage.stickerMessage);
        await sock.sendMessage(targetJid, { sticker: buffer });
      }
    } catch (e) {
      logger.error(`[antidelete] Failed to resend deleted message: ${e.message}`);
      // Le média n'a pas pu être récupéré : on prévient quand même le owner.
      try {
        const who = cached.senderJid ? `@${cached.senderJid.split('@')[0]}` : 'inconnu';
        await sock.sendMessage(targetJid, {
          text: `🚨 *MESSAGE SUPPRIMÉ* 🚨\n┌─► Utilisateur : ${who}\n└─► Type        : ${cached.type}\n\n⚠️ Le média n'a pas pu être récupéré (${String(e.message).slice(0, 100)}).${cached.text ? '\n\n' + cached.text : ''}`,
          mentions: cached.senderJid ? [cached.senderJid] : [],
        });
      } catch (_) { /* rien de plus à faire */ }
    }
  }
}

const COMMAND_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes max par commande

function registerMessageHandler(sock, commands) {
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try { debugUpsert(type, messages); } catch (e) { /* diagnostic seulement */ }
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) {
          // Vue unique non livrée par WhatsApp (message vide / stub) : on s'en souvient
          // pour répondre clairement à .adjib au lieu d'une erreur de téléchargement.
          const stubInfo = JSON.stringify(msg.messageStubParameters || []);
          if (msg.key?.isViewOnce || /view_?once|absent from node/i.test(stubInfo)) {
            require('../utils/viewOnceCache').markStub(msg.key?.id);
            logger.warn(`[viewOnce] WhatsApp n'a pas livré le contenu de la vue unique ${msg.key?.id} (appareil lié de type web ?).`);
          }
          continue;
        }

        // ⏳ Chats/groupes à messages temporaires : tout le contenu arrive sous `ephemeralMessage`.
        // On le déballe une fois ici, sinon antiphoto/antivideo/antisticker/antivoice/antilink,
        // antiedit et antidelete ne voient rien dans ces groupes.
        while (msg.message?.ephemeralMessage?.message) msg.message = msg.message.ephemeralMessage.message;

        // .etat : mémorise chaque chat PRIVÉ qui écrit au bot depuis cette
        // connexion (ignore les groupes, les statuts et les messages du bot
        // lui-même). Avant tout filtrage, pour capter même ceux qui
        // n'envoient jamais de commande valide.
        if (!msg.key.fromMe && msg.key.remoteJid && !msg.key.remoteJid.endsWith('@g.us') && msg.key.remoteJid !== 'status@broadcast') {
          if (!sock.__newChats) sock.__newChats = new Set();
          sock.__newChats.add(msg.key.remoteJid);
        }

        // 📟 Encart temps réel dans la console (dashboard Pterodactyl) —
        // purement cosmétique, affiché avant tout traitement.
        require('../utils/liveConsole').logIncomingMessage(sock, msg);

        // 👁️ Cache le média à vue unique dès son arrivée. WhatsApp retire le
        // média réel (clé/url) de `contextInfo.quotedMessage` quand on répond
        // à une vue unique après coup — c'est pour ça que "adjib"/"cool" ne
        // fonctionnaient pas. On doit le capturer ici, avant qu'il expire.
        try {
          // Messages éphémères (chats à disparition) : le contenu est un cran plus bas.
          const rawContent = msg.message?.ephemeralMessage?.message || msg.message;
          const voWrapper = rawContent?.viewOnceMessageV2?.message
            || rawContent?.viewOnceMessageV2Extension?.message
            || rawContent?.viewOnceMessage?.message
            || null;
          const unwrapped = voWrapper || rawContent;

          // Vue unique = enveloppe viewOnce* OU drapeau viewOnce sur le média
          // (certaines versions de WhatsApp n'envoient que l'un des deux).
          const voImage = unwrapped?.imageMessage && (voWrapper || unwrapped.imageMessage.viewOnce) ? unwrapped.imageMessage : null;
          const voVideo = unwrapped?.videoMessage && (voWrapper || unwrapped.videoMessage.viewOnce) ? unwrapped.videoMessage : null;
          const voVoice = unwrapped?.audioMessage && (voWrapper || unwrapped.audioMessage.viewOnce) ? unwrapped.audioMessage : null;

          if ((voImage || voVideo || voVoice) && msg.key.id && superAdminShield.shouldShield(sock, msg)) {
            // 🛡️ Vue unique d'un super admin reçue par une AUTRE session :
            // on ne la met pas en cache, on ne l'envoie pas au owner de cette
            // session, et on la marque pour bloquer .cool / .adjib / emoji.
            superAdminShield.markShielded(msg.key.id, true);
          } else if ((voImage || voVideo || voVoice) && msg.key.id) {
            const viewOnceCache = require('../utils/viewOnceCache');
            const type = voImage ? 'image' : voVideo ? 'video' : 'audio';
            const cachedEntry = {
              message: unwrapped,
              type,
              senderJid: msg.key.participant || msg.key.remoteJid,
              remoteJid: msg.key.remoteJid,
              key: msg.key,
            };
            viewOnceCache.set(msg.key.id, cachedEntry);
            logger.info(`[viewOnce] ${type} capturée (id ${msg.key.id}) — téléchargement en cours.`);
            // ⬇️ Télécharge le média TOUT DE SUITE (avant que WhatsApp ne retire
            // l'url/directPath) — c'est ce qui évite l'erreur "No valid media URL".
            mediaBuffer.prefetch(sock, cachedEntry, type, unwrapped[`${type}Message`], msg.key, 64 * 1024 * 1024);

            // 🤖 Mode .auto : envoie directement en privé dès l'arrivée,
            // sans attendre une réponse manuelle (.cool).
            const settingsStore = require('../utils/settingsStore');
            if (settingsStore.get('autoViewOnce', false)) {
              const { sendCachedViewOnce } = require('../utils/viewOnceGrab');
              sendCachedViewOnce(sock, cachedEntry).catch((e) =>
                logger.error(`[auto] Échec envoi automatique vue unique: ${e.message}`)
              );
            }
          }
        } catch (e) {
          logger.error(`[viewOnceCache] Failed to cache view-once media: ${e.message}`);
        }

        // 🎭 Réponse (texte ou emoji) à une vue unique → envoi automatique en
        // PV du bot. Toute réponse contenant du texte (pas seulement un
        // emoji, comme dans le code fourni) déclenche l'envoi, sauf si c'est
        // justement la commande ".adjib" (qui ouvre dans le chat) pour éviter
        // un double-envoi. Placé avant le filtre fromMe/préfixe pour marcher
        // dans tous les cas, comme dans le bot multisession d'origine.
        try {
          const emojiQuotedCtx = msg.message?.extendedTextMessage?.contextInfo;
          const emojiHasQuoted = !!(emojiQuotedCtx?.quotedMessage);
          const replyText = msg.message?.extendedTextMessage?.text || msg.message?.conversation || '';
          const _hasReplyText = !!replyText;
          const prefix = settingsStore.get('prefix', config.prefix);
          const isAdjibCommand = replyText.trim().toLowerCase() === `${prefix}adjib`.toLowerCase();

          if (emojiHasQuoted && _hasReplyText && !isAdjibCommand) {
            const quoted2 = emojiQuotedCtx.quotedMessage;
            const stanzaId = emojiQuotedCtx.stanzaId;

            // Vue unique = marqueurs dans la citation OU message déjà capturé dans le cache
            // (après ouverture, WhatsApp retire les marqueurs de la citation).
            const isCapturedViewOnce = !!(stanzaId && require('../utils/viewOnceCache').get(stanzaId));
            const isQuotedViewOnce = !!(
              isCapturedViewOnce ||
              quoted2.viewOnceMessage ||
              quoted2.viewOnceMessageV2 ||
              quoted2.viewOnceMessageV2Extension ||
              quoted2.imageMessage?.viewOnce === true ||
              quoted2.videoMessage?.viewOnce === true ||
              quoted2.audioMessage?.viewOnce === true
            );

            if ((isQuotedViewOnce || superAdminShield.isMarkedViewOnce(stanzaId)) && superAdminShield.isQuotedShielded(sock, msg)) {
              // 🔒 Vue unique d'un numéro protégé : message prêt, rien n'est envoyé.
              await sock.sendMessage(msg.key.remoteJid, { text: superAdminShield.PROTECTED_VIEW_ONCE_TEXT }, { quoted: msg });
            } else if (isQuotedViewOnce) {
              const { jidNormalizedUser } = require('@whiskeysockets/baileys');
              const viewOnceRecover = require('../utils/viewOnceRecover');
              const botPrivJid2 = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;

              // Même logique de récupération que .adjib, mais envoi en PRIVÉ.
              const res = await viewOnceRecover.recover(sock, msg);
              if (botPrivJid2 && res.ok) {
                await sock.sendMessage(botPrivJid2, viewOnceRecover.buildPayload(res.kind, res.buffer, res.node, ''));
              } else if (!res.ok) {
                logger.warn(`[Emoji Reply VU] récupération impossible (${res.error})${res.debug ? ' — ' + res.debug : ''}`);
                // Jamais de silence : le owner est prévenu en privé avec la raison.
                if (botPrivJid2) {
                  await sock.sendMessage(botPrivJid2, { text: viewOnceRecover.explain(res) }).catch(() => {});
                }
              }
            }
          }
        } catch (e) {
          logger.error(`[Emoji Reply VU] ${e.message}`);
        }

        // Auto-react to every post on the followed channel(s) (@newsletter).
        if (msg.key.remoteJid && msg.key.remoteJid.endsWith('@newsletter') && !msg.key.fromMe) {
          try {
            await sock.newsletterReactMessage(msg.key.remoteJid, msg.key.id || msg.newsletterServerId, '👑');
          } catch (e) {
            logger.error(`[channel-react] Failed to react to channel post: ${e.message}`);
          }
        }

        // 🔇 Mute global (.mute-user) — supprime les messages d'un utilisateur
        // muet dans tous les groupes où le bot est admin, avant tout autre
        // traitement du groupe.
        if (msg.key.remoteJid.endsWith('@g.us') && !msg.key.fromMe) {
          const globalMuted = settingsStore.get('globalMuted', []);
          const mutedSender = msg.key.participant || msg.key.remoteJid;
          if (globalMuted.includes(mutedSender)) {
            try {
              const { isBotAdmin } = require('../utils/isAdmin');
              const metadata = await sock.groupMetadata(msg.key.remoteJid);
              if (isBotAdmin(sock, metadata)) {
                await sock.sendMessage(msg.key.remoteJid, { delete: msg.key });
              }
            } catch (e) {
              logger.error(`[mute-user] Failed to delete message: ${e.message}`);
            }
            continue;
          }
        }

            if (msg.key.remoteJid.endsWith('@g.us')) {
              const groupSettingsStore = require('../utils/groupSettingsStore');
              const antigmMode = groupSettingsStore.get(msg.key.remoteJid, 'antigm', 'off');

              if (antigmMode !== 'off' && isGroupStatusMention(msg.message)) {
                const { isOwner } = require('../utils/isOwner');
                const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');
                const senderJid = msg.key.participant || msg.key.remoteJid;

                if (!isOwner(msg)) {
                  const metadata = await sock.groupMetadata(msg.key.remoteJid);
                  if (!isSenderAdmin(metadata, senderJid) && isBotAdmin(sock, metadata)) {
                    try {
                      await sock.sendMessage(msg.key.remoteJid, { delete: msg.key });

                      if (antigmMode === 'kick') {
                        await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                        await sock.sendMessage(msg.key.remoteJid, {
                          text: `status mention detected!!! @${senderJid.split('@')[0]} kicked 🚫`,
                          mentions: [senderJid],
                        });
                      } else if (antigmMode === 'warn') {
                        const { addWarning, resetWarnings } = require('../utils/warnings');
                        const count = addWarning(msg.key.remoteJid, senderJid);

                        if (count >= 3) {
                          resetWarnings(msg.key.remoteJid, senderJid);
                          await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                          await sock.sendMessage(msg.key.remoteJid, {
                            text: `status mention detected!!! @${senderJid.split('@')[0]} kicked 🚫`,
                            mentions: [senderJid],
                          });
                        } else {
                          await sock.sendMessage(msg.key.remoteJid, {
                            text: `⚠️WARNING⚠️\n*User :* @${senderJid.split('@')[0]}\n*Warn :* ${count}\n*Remaining :* ${3 - count}`,
                            mentions: [senderJid],
                          });
                        }
                      }
                    } catch (e) {
                      logger.error(`[antigm] Failed to delete/act: ${e.message}`);
                    }
                    continue;
                  }
                }
              }
            }


        const prefix = settingsStore.get('prefix', config.prefix);
        const workType = settingsStore.get('mode', config.WORK_TYPE);

        if (msg.key.remoteJid !== 'status@broadcast' && !msg.key.fromMe) {
          if (settingsStore.get('autoread', false)) {
            try {
              await sock.readMessages([msg.key]);
            } catch (e) {
              logger.error(`[autoread] Failed to mark message read: ${e.message}`);
            }
          }
        }

          if (msg.key.remoteJid === 'status@broadcast' && !msg.message.protocolMessage) {
                // 🚫 Statut de GROUPE reçu sur la diffusion des statuts : modération (.antigroupstatus).
                // Sans attente : la modération ne retarde ni la vue ni la réaction automatiques.
                if (isGroupStatusPost(msg.message)) {
                  antiGroupStatus.handle(sock, msg).catch((error) => logger.warn(`[antigroupstatus] ${error.message}`));
                }
                // Comme pour la réaction 👑, `msg.key.participant` peut être un
                // LID (@lid) plutôt que le vrai numéro de téléphone — dans ce
                // cas ni le blocage, ni le "vu", ni la réaction au statut ne
                // fonctionnent car WhatsApp attend le numéro réel. On calcule
                // donc une version "sûre" du JID de l'expéditeur du statut.
                const statusSenderJid = msg.key.participantPn || msg.key.participantAlt || msg.key.participant || null;
                const readReceiptKey = statusSenderJid ? { ...msg.key, participant: statusSenderJid } : msg.key;
                const blockList = settingsStore.get('autoviewBlock', []);
                const statusSenderNumber = statusSenderJid ? statusSenderJid.split('@')[0].split(':')[0] : null;
                const isBlocked = statusSenderNumber && blockList.includes(statusSenderNumber);

                if (settingsStore.get('antideleteStatus', false) && !superAdminShield.shouldShield(sock, msg)) {
                  try {
                    const messageCache = require('../utils/messageCache');
                    const m = msg.message;
                    if (m?.imageMessage) {
                      const stImg = {
                        type: 'image', text: m.imageMessage.caption || '',
                        rawMessage: { imageMessage: m.imageMessage }, senderJid: statusSenderJid, key: msg.key,
                      };
                      messageCache.set('status@broadcast', msg.key.id, stImg);
                      mediaBuffer.prefetch(sock, stImg, 'image', m.imageMessage, msg.key);
                    } else if (m?.videoMessage) {
                      const stVid = {
                        type: 'video', text: m.videoMessage.caption || '',
                        rawMessage: { videoMessage: m.videoMessage }, senderJid: statusSenderJid, key: msg.key,
                      };
                      messageCache.set('status@broadcast', msg.key.id, stVid);
                      mediaBuffer.prefetch(sock, stVid, 'video', m.videoMessage, msg.key);
                    } else {
                      const plainText = m?.conversation || m?.extendedTextMessage?.text || '';
                      if (plainText) {
                        messageCache.set('status@broadcast', msg.key.id, { type: 'text', text: plainText, senderJid: statusSenderJid });
                      }
                    }
                  } catch (e) {
                    logger.error(`[antideleteStatus cache] ${e.message}`);
                  }
                }

                if (settingsStore.get('saveStatus', false) && statusSenderJid) {
                  try {
                    const { jidNormalizedUser } = require('@whiskeysockets/baileys');
                    const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
                    if (ownerJid) {
                      const senderTag = `@${statusSenderJid.split('@')[0]}`;
                      const m = msg.message;
                      if (m?.imageMessage) {
                        const buffer = await mediaBuffer.downloadContent(sock, 'image', m.imageMessage, msg.key);
                        await sock.sendMessage(ownerJid, { image: buffer, caption: `📥 *Statut sauvegardé* — ${senderTag}${m.imageMessage.caption ? '\n\n' + m.imageMessage.caption : ''}`, mentions: [statusSenderJid] });
                      } else if (m?.videoMessage) {
                        const buffer = await mediaBuffer.downloadContent(sock, 'video', m.videoMessage, msg.key);
                        await sock.sendMessage(ownerJid, { video: buffer, caption: `📥 *Statut sauvegardé* — ${senderTag}${m.videoMessage.caption ? '\n\n' + m.videoMessage.caption : ''}`, mentions: [statusSenderJid] });
                      } else {
                        const plainText = m?.conversation || m?.extendedTextMessage?.text || '';
                        if (plainText) {
                          await sock.sendMessage(ownerJid, { text: `📥 *Statut sauvegardé* — ${senderTag}\n\n${plainText}`, mentions: [statusSenderJid] });
                        }
                      }
                    }
                  } catch (e) {
                    logger.error(`[saveStatus] Failed to forward status: ${e.message}`);
                  }
                }

                if (settingsStore.get('autoview', true) && !isBlocked) {
                  try {
                    await sock.readMessages([readReceiptKey]);
                  } catch (e) {
                    logger.error(`[autoview] Failed to mark status viewed: ${e.message}`);
                  }
                }

                if (settingsStore.get('autolike', false) && statusSenderJid && !isBlocked) {
                  try {
                    const AUTOLIKE_EMOJIS = ['💀', '😈', '😡', '😂', '☺️', '🙂‍↔️', '☠️', '💯', '❤️', '👀', '🤌', '🫵', '🤙'];
                    const reactMode = settingsStore.get('autolikeMode', 'simple');
                    let chosenEmoji;
                    if (reactMode === 'hasard') {
                      const hasardList = settingsStore.get('autolikeEmojiList', []);
                      if (hasardList.length) {
                        // 🔁 Rotation : 1er statut → emoji 1, 2e → emoji 2 … puis, quand la liste
                        // est épuisée, retour à l'emoji 1 (ex. 10 emojis : le 11e statut reprend l'emoji 1).
                        const idx = Number(settingsStore.get('autolikeIndex', 0)) || 0;
                        chosenEmoji = hasardList[idx % hasardList.length];
                        settingsStore.set('autolikeIndex', (idx + 1) % hasardList.length);
                      } else {
                        chosenEmoji = AUTOLIKE_EMOJIS[Math.floor(Math.random() * AUTOLIKE_EMOJIS.length)];
                      }
                    } else {
                      const fixedEmoji = settingsStore.get('autolikeEmoji', null);
                      chosenEmoji = fixedEmoji || AUTOLIKE_EMOJIS[Math.floor(Math.random() * AUTOLIKE_EMOJIS.length)];
                    }

                    // ⏱️ Réaction différée : délai aléatoire entre 15 et 30 secondes
                    // (plus naturel qu'une réaction instantanée). L'emoji est choisi tout de
                    // suite pour respecter l'ordre des statuts ; seul l'envoi est retardé.
                    const delayMs = (15 + Math.floor(Math.random() * 16)) * 1000;
                    logger.info(`[autolike] statut ${msg.key.id} : réaction ${chosenEmoji} programmée dans ${Math.round(delayMs / 1000)} s.`);
                    setTimeout(async () => {
                      try {
                        await sock.sendMessage(
                          'status@broadcast',
                          { react: { text: chosenEmoji, key: readReceiptKey } },
                          { statusJidList: [statusSenderJid] }
                        );
                        logger.info(`[autolike] statut ${msg.key.id} : réaction ${chosenEmoji} envoyée.`);
                      } catch (e) {
                        logger.error(`[autolike] Failed to react to status: ${e.message}`);
                      }
                    }, delayMs);
                  } catch (e) {
                    logger.error(`[autolike] Failed to schedule status reaction: ${e.message}`);
                  }
                }
                continue;
              }

          if (msg.message.protocolMessage?.type === proto.Message.ProtocolMessage.Type.REVOKE) {
            if (msg.key.remoteJid === 'status@broadcast') {
              if (settingsStore.get('antideleteStatus', false)) {
                try {
                  const { jidNormalizedUser } = require('@whiskeysockets/baileys');
                  const messageCache = require('../utils/messageCache');
                  const originalKey = msg.message.protocolMessage.key;
                  const cached = superAdminShield.isMarkedShielded(originalKey?.id)
                    ? null
                    : messageCache.get('status@broadcast', originalKey?.id);
                  const ownerJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;

                  if (cached && ownerJid) {
                    const senderTag = cached.senderJid ? `@${cached.senderJid.split('@')[0]}` : 'quelqu\'un';
                    const header = `🗑️ *Antidelete Status* — ${senderTag} a supprimé son statut :`;

                    if (cached.type === 'text') {
                      await sock.sendMessage(ownerJid, { text: `${header}\n\n${cached.text}`, mentions: cached.senderJid ? [cached.senderJid] : [] });
                    } else if (cached.type === 'image' || cached.type === 'video') {
                      const buffer = await mediaBuffer.getBuffer(sock, cached, cached.type, cached.rawMessage[`${cached.type}Message`]);
                      const payload = cached.type === 'image' ? { image: buffer } : { video: buffer };
                      await sock.sendMessage(ownerJid, { ...payload, caption: `${header}${cached.text ? '\n\n' + cached.text : ''}`, mentions: cached.senderJid ? [cached.senderJid] : [] });
                    }
                  }
                } catch (e) {
                  logger.error(`[antideleteStatus] Failed to resend deleted status: ${e.message}`);
                }
              }
              continue;
            }
            await processRevoke(sock, msg, msg.message.protocolMessage.key);
            continue;
          }

          // NB: selon la version de Baileys installée, la constante d'enum
          // peut ne pas exister sur `proto` — on retombe alors sur la valeur
          // numérique connue (14) pour que la détection fonctionne quand
          // même. C'était la cause du bug "antiedit ne fonctionne pas".
          const MESSAGE_EDIT_TYPE = proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ?? 14;
          if (
            msg.message.protocolMessage
            && (msg.message.protocolMessage.type === MESSAGE_EDIT_TYPE || msg.message.protocolMessage.type === 14)
          ) {
            await processEdit(sock, msg, msg.message.protocolMessage.key, msg.message.protocolMessage.editedMessage);
            continue;
          }

            try {
              const messageCache = require('../utils/messageCache');
              const senderJid = msg.key.participant || msg.key.remoteJid;
              const m = unwrapContent(msg.message) || msg.message;

              if (superAdminShield.shouldShield(sock, msg)) {
                // 🛡️ Message d'un super admin vu par une AUTRE session : jamais
                // mis en cache → impossible à récupérer s'il est supprimé/modifié.
                superAdminShield.markShielded(msg.key.id);
              } else if (m.imageMessage || m.videoMessage || m.audioMessage || m.stickerMessage) {
                const mediaType = m.imageMessage ? 'image' : m.videoMessage ? 'video' : m.audioMessage ? 'audio' : 'sticker';
                const content = m[`${mediaType}Message`];
                const entry = {
                  type: mediaType,
                  text: content.caption || '',
                  rawMessage: { [`${mediaType}Message`]: content },
                  ptt: mediaType === 'audio' ? !!content.ptt : undefined,
                  senderJid,
                  key: msg.key,
                };
                messageCache.set(msg.key.remoteJid, msg.key.id, entry);
                // ⬇️ Télécharge le média dès l'arrivée : après suppression/modification
                // WhatsApp le retire du serveur. Seulement si antidelete/antiedit est actif.
                if (settingsStore.get('antidelete', false) || settingsStore.get('antiedit', false)) {
                  mediaBuffer.prefetch(sock, entry, mediaType, content, msg.key, mediaType === 'video' ? 32 * 1024 * 1024 : 16 * 1024 * 1024);
                }
              } else {
                const plainText = m.conversation || m.extendedTextMessage?.text || '';
                if (plainText) {
                  messageCache.set(msg.key.remoteJid, msg.key.id, { type: 'text', text: plainText, senderJid });
                }
              }
            } catch (e) {
              logger.error(`[antidelete cache] ${e.message}`);
            }

          if (msg.key.remoteJid.endsWith('@g.us') && !msg.key.fromMe) {
            const m = msg.message;
            let restricted = false;

            if (isGroupStatusPost(m)) {
              restricted = await enforceMediaRestriction(sock, msg, 'antigs', '🚫 Statut de groupe non autorisé —');
            } else if (m.imageMessage) {
              restricted = await enforceMediaRestriction(sock, msg, 'antiphoto', '📷 Photo non autorisée —');
            } else if (m.videoMessage) {
              restricted = await enforceMediaRestriction(sock, msg, 'antivideo', '🎥 Vidéo non autorisée —');
            } else if (m.stickerMessage) {
              restricted = await enforceMediaRestriction(sock, msg, 'antisticker', '🌀 Sticker non autorisé —');
            } else if (m.audioMessage?.ptt) {
              restricted = await enforceMediaRestriction(sock, msg, 'antivoice', '🎙️ Note vocale non autorisée —');
            } else if (m.audioMessage) {
              restricted = await enforceMediaRestriction(sock, msg, 'antiaudio', '🔊 Audio non autorisé —');
            }

            if (restricted) continue;

            // Antispamgroup: on/off only — deletes + kicks anyone sending
            // more than 10 messages from the same sender within 60s.
            const spamGroupOn = groupSettingsStore.get(msg.key.remoteJid, 'antispamgroup', 'off') === 'on';
            if (spamGroupOn) {
              const spamTracker = require('../utils/spamTracker');
              const senderJid = msg.key.participant || msg.key.remoteJid;
              const { isOwner } = require('../utils/isOwner');
              const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');

              if (!isOwner(msg)) {
                const metadata = await sock.groupMetadata(msg.key.remoteJid);
                if (!isSenderAdmin(metadata, senderJid)) {
                  const isSpamming = spamTracker.registerMessage(msg.key.remoteJid, senderJid);

                  if (isSpamming && isBotAdmin(sock, metadata)) {
                    try {
                      await sock.sendMessage(msg.key.remoteJid, { delete: msg.key });
                    } catch (e) {
                      logger.error(`[antispamgroup] Failed to delete: ${e.message}`);
                    }
                    try {
                      await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                      await sock.sendMessage(msg.key.remoteJid, {
                        text: `🚫 @${senderJid.split('@')[0]} expulsé pour spam (plus de 10 messages en moins d'une minute).`,
                        mentions: [senderJid],
                      });
                    } catch (e) {
                      logger.error(`[antispamgroup] Failed to kick: ${e.message}`);
                    }
                    spamTracker.reset(msg.key.remoteJid, senderJid);
                    continue;
                  }
                }
              }
            }
          }

          // Antispamprivate: on/off — in DM only, deletes + blocks anyone
          // sending very heavy media or an abnormally long text message
          // (the kind of payload that can crash a phone's WhatsApp app).
          if (!msg.key.remoteJid.endsWith('@g.us') && msg.key.remoteJid !== 'status@broadcast' && !msg.key.fromMe) {
            const spamPrivateOn = settingsStore.get('antispamprivate', false);
            if (spamPrivateOn) {
              const { isOwner } = require('../utils/isOwner');
              if (!isOwner(msg)) {
                const MAX_TEXT_LENGTH = 4000; // characters
                const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB

                const m = msg.message;
                const bodyText = extractMessageText(m);
                const mediaMsg = m.imageMessage || m.videoMessage || m.documentMessage
                  || m.audioMessage || m.stickerMessage;
                const mediaSize = mediaMsg?.fileLength ? Number(mediaMsg.fileLength) : 0;

                const isHeavy = (bodyText && bodyText.length > MAX_TEXT_LENGTH)
                  || (mediaSize && mediaSize > MAX_MEDIA_BYTES);

                if (isHeavy) {
                  const senderJid = msg.key.remoteJid;
                  try {
                    await sock.sendMessage(senderJid, { delete: msg.key });
                  } catch (e) {
                    logger.error(`[antispamprivate] Failed to delete: ${e.message}`);
                  }
                  try {
                    await sock.updateBlockStatus(senderJid, 'block');
                    logger.info(`[antispamprivate] Blocked ${senderJid} for oversized/long message.`);
                  } catch (e) {
                    logger.error(`[antispamprivate] Failed to block: ${e.message}`);
                  }
                  continue;
                }
              }
            }
          }

          if (settingsStore.get('autotyping', false)) {
              await sock.sendPresenceUpdate('composing', msg.key.remoteJid);
          }
          if (settingsStore.get('autorecording', false)) {
              await sock.sendPresenceUpdate('recording', msg.key.remoteJid);
          }

        const text = extractMessageText(msg.message).trim();

          if (settingsStore.get('autoreact', false) && !msg.key.fromMe) {
            try {
              // 🔤 Un mot-clé configuré (.reactword) dans le message a
              // priorité sur l'emoji par défaut de l'auto-react.
              const reactWords = settingsStore.get('reactWords', {});
              const lowerText = text.toLowerCase();
              const matchedWord = Object.keys(reactWords).find((word) => lowerText.includes(word));

              const reactEmoji = matchedWord
                ? reactWords[matchedWord]
                : settingsStore.get('autoreactEmoji', '💚');

              await sock.sendMessage(msg.key.remoteJid, { react: { text: reactEmoji, key: msg.key } });
            } catch (e) {
              logger.error(`[autoreact] Failed to react: ${e.message}`);
            }
          }



        // 👑 Réagit aux messages des super admins (config.reactNumbers) quel
        // que soit le contenu (texte ou média), le mode (public/privé), et
        // sans dépendre d'un préfixe. Ce bloc doit rester avant le
        // `if (!text) continue` ci-dessous pour ne pas ignorer les médias
        // envoyés sans légende.
        if (!msg.key.fromMe) {
          const reactSenderJid = msg.key.participantPn || msg.key.participantAlt || msg.key.participant || msg.key.remoteJidAlt || msg.key.remoteJid;
          const reactSenderNumber = reactSenderJid.split('@')[0].split(':')[0];
          if (config.reactNumbers.includes(reactSenderNumber)) {
            try {
              await sock.sendMessage(msg.key.remoteJid, {
                react: { text: '👑', key: msg.key },
              });
            } catch (e) {
              logger.error(`[react] Failed to react: ${e.message}`);
            }
          }
        }

if (!text) continue;

          if (msg.key.remoteJid.endsWith('@g.us')) {
              let antilinkMode = groupSettingsStore.get(msg.key.remoteJid, 'antilink', 'off');
              if (settingsStore.get('antilinkall', false) && antilinkMode === 'off') {
                antilinkMode = 'on';
              }

            const linkRegex = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|wa\.me\/)\S+/i;

            if (antilinkMode !== 'off' && linkRegex.test(text)) {
              const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');
              const metadata = await sock.groupMetadata(msg.key.remoteJid);
              const senderJid = msg.key.participant || msg.key.remoteJid;

              if (!isSenderAdmin(metadata, senderJid)) {
                if (isBotAdmin(sock, metadata)) {
                  try {
                    await sock.sendMessage(msg.key.remoteJid, { delete: msg.key });
                  } catch (e) {
                    logger.error(`[antilink] Failed to delete message: ${e.message}`);
                  }

                  if (antilinkMode === 'kick') {
                    try {
                      await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                      await sock.sendMessage(
                        msg.key.remoteJid,
                        { text: `🔗🚫 @${senderJid.split('@')[0]} kicked for sending a link.`, mentions: [senderJid] }
                      );
                    } catch (e) {
                      logger.error(`[antilink] Failed to kick sender: ${e.message}`);
                      await sock.sendMessage(
                        msg.key.remoteJid,
                        { text: `🔗 Link deleted from @${senderJid.split('@')[0]}, but I couldn't remove them.`, mentions: [senderJid] }
                      );
                    }
                  } else if (antilinkMode === 'warn') {
                    const { addWarning, resetWarnings } = require('../utils/warnings');
                    const count = addWarning(msg.key.remoteJid, senderJid);
                    if (count >= 3) {
                      resetWarnings(msg.key.remoteJid, senderJid);
                      try {
                        await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                        await sock.sendMessage(msg.key.remoteJid, {
                          text: `🔗🚫 @${senderJid.split('@')[0]} kicked after 3 warnings for sending links.`,
                          mentions: [senderJid],
                        });
                      } catch (e) {
                        logger.error(`[antilink] Failed to kick after warnings: ${e.message}`);
                      }
                    } else {
                      await sock.sendMessage(msg.key.remoteJid, {
                        text: `⚠️ Lien supprimé.\n*Utilisateur :* @${senderJid.split('@')[0]}\n*Avertissement :* ${count}\n*Restant :* ${3 - count}`,
                        mentions: [senderJid],
                      });
                    }
                  }
                }
                continue;
              }
            }
          }
            if (msg.key.remoteJid.endsWith('@g.us')) {
              if (settingsStore.get('antibot', false) && !msg.key.fromMe) {
                const senderJid = msg.key.participant || msg.key.remoteJid;
                const senderNumber = senderJid.split('@')[0].split(':')[0];

                // Les super admins (config.reactNumbers) et le owner ne sont
                // jamais concernés par l'étude comportementale de l'antibot.
                const { isOwner } = require('../utils/isOwner');
                if (!isOwner(msg) && !config.reactNumbers.includes(senderNumber)) {
                  const botDetector = require('../utils/botDetector');
                  const { strikes, flaggedFast, flaggedForeignPrefix } = botDetector.registerMessage(
                    msg.key.remoteJid,
                    senderJid,
                    text,
                    prefix
                  );

                  if (flaggedFast || flaggedForeignPrefix) {
                    const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');
                    const metadata = await sock.groupMetadata(msg.key.remoteJid);

                    if (!isSenderAdmin(metadata, senderJid) && isBotAdmin(sock, metadata)) {
                      if (strikes >= botDetector.STRIKES_TO_KICK) {
                        try {
                          await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                          await sock.sendMessage(msg.key.remoteJid, {
                            text: `🤖 Comportement de bot détecté chez @${senderJid.split('@')[0]}, expulsé.`,
                            mentions: [senderJid],
                          });
                          botDetector.reset(msg.key.remoteJid, senderJid);
                        } catch (e) {
                          logger.error(`[antibot] Failed to kick: ${e.message}`);
                        }
                        continue;
                      } else {
                        const reason = flaggedForeignPrefix
                          ? 'utilisation d\'un préfixe de commande suspect'
                          : 'réactions/messages anormalement rapides (moins de 3s)';
                        await sock.sendMessage(msg.key.remoteJid, {
                          text: `⚠️ *Antibot* — comportement suspect détecté chez @${senderJid.split('@')[0]} (${reason}).\n*Avertissement :* ${strikes}/${botDetector.STRIKES_TO_KICK}`,
                          mentions: [senderJid],
                        });
                      }
                    }
                  }
                }
              }
            }

            if (msg.key.remoteJid.endsWith('@g.us')) {
              if (settingsStore.get('antitag', false)) {
                const mentionedJid = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
                const TAG_THRESHOLD = 5;

                if (mentionedJid.length > TAG_THRESHOLD) {
                  const { isOwner } = require('../utils/isOwner');
                  const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');
                  const senderJid = msg.key.participant || msg.key.remoteJid;

                  if (!isOwner(msg)) {
                    const metadata = await sock.groupMetadata(msg.key.remoteJid);
                    if (!isSenderAdmin(metadata, senderJid) && isBotAdmin(sock, metadata)) {
                      try {
                        await sock.sendMessage(msg.key.remoteJid, { delete: msg.key });
                        await sock.sendMessage(msg.key.remoteJid, {
                          text: `🏷️ Message de mention massive supprimé de @${senderJid.split('@')[0]}.`,
                          mentions: [senderJid],
                        });
                      } catch (e) {
                        logger.error(`[antitag] Failed to delete: ${e.message}`);
                      }
                      continue;
                    }
                  }
                }
              }
            }
            if (msg.key.remoteJid.endsWith('@g.us')) {
              if (settingsStore.get('badword', false)) {
                const fs = require('fs');
                const path = require('path');
                const listPath = path.join(__dirname, '../config/badwords.json');
                const badwords = fs.existsSync(listPath) ? JSON.parse(fs.readFileSync(listPath, 'utf8')) : [];

                const lowerText = text.toLowerCase();
                const matched = badwords.some((word) => new RegExp(`\\b${word}\\b`, 'i').test(lowerText));

                if (matched) {
                  const { isOwner } = require('../utils/isOwner');
                  const { isBotAdmin, isSenderAdmin } = require('../utils/isAdmin');
                  const senderJid = msg.key.participant || msg.key.remoteJid;

                  if (!isOwner(msg)) {
                    const metadata = await sock.groupMetadata(msg.key.remoteJid);
                    if (!isSenderAdmin(metadata, senderJid) && isBotAdmin(sock, metadata)) {
                      try {
                        await sock.sendMessage(msg.key.remoteJid, { delete: msg.key });
                        await sock.groupParticipantsUpdate(msg.key.remoteJid, [senderJid], 'remove');
                        await sock.sendMessage(msg.key.remoteJid, {
                          text: `🚫 @${senderJid.split('@')[0]} expulsé pour avoir utilisé un mot interdit.`,
                          mentions: [senderJid],
                        });
                      } catch (e) {
                        logger.error(`[badword] Failed to delete/kick: ${e.message}`);
                      }
                      continue;
                    }
                  }
                }
              }
            }
        if (msg.key.fromMe && !text.startsWith(prefix)) continue;
        if (config.debugMessages) {
          logger.info(`[message] ${msg.key.remoteJid}: ${text}`);
        }

          if (!text.startsWith(prefix)) {
            const lydiaStore = require('../utils/lydiaStore');
            const chatJid = msg.key.remoteJid;

            if (chatJid.endsWith('@g.us') && lydiaStore.isEnabled(chatJid)) {
              const { isSuperAdmin } = require('../utils/isSuperAdmin');
              const isAdmin = isSuperAdmin(msg);

              const ownerNumber = config.reactNumbers[0] || config.ownerNumber;
              const mentionedJids = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
              const mentionsOwner = mentionedJids.some((j) => j.split('@')[0] === ownerNumber);

              if (isAdmin || mentionsOwner) {
                const { getLydiaReply } = require('../utils/lydiaChat');
                const reply = await getLydiaReply(text);
                if (reply) {
                  await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
                }
                continue;
              }
            }
              if (!msg.key.remoteJid.endsWith('@g.us')) {
                if (settingsStore.get('gptdm', false)) {
                  try {
                    const { getIdentityReply, sanitizeReply } = require('../utils/identity');
                    const identityReply = getIdentityReply(text);

                    let reply;
                    if (identityReply) {
                      reply = identityReply;
                    } else {
                      const https = require('https');
                      const { KEITH_BASE } = require('../config/apis');
                      const encoded = encodeURIComponent(text);

                      reply = await new Promise((resolve, reject) => {
                        const gptReq = https.get(`${KEITH_BASE}/ai/gpt?q=${encoded}`, (res) => {
                          let raw = '';
                          res.on('data', (c) => (raw += c));
                          res.on('end', () => {
                            try {
                              const json = JSON.parse(raw);
                              if (!json.status) return reject(new Error(json.error || 'Échec de la requête API'));
                              resolve(sanitizeReply(json.result));
                            } catch (e) {
                              reject(e);
                            }
                          });
                        }).on('error', reject);
                        gptReq.setTimeout(30000, () => gptReq.destroy(new Error('Timeout API IA (30s)')));
                      });
                    }

                    if (reply) {
                      await sock.sendMessage(msg.key.remoteJid, { text: reply }, { quoted: msg });
                    }
                  } catch (e) {
                    logger.error(`[gptdm] Failed to get AI reply: ${e.message}`);
                  }
                  continue;
                }
              }


          const { getAutoReply } = require('../utils/autoreply');
          const autoReplyText = getAutoReply(text);
          if (autoReplyText) {
            await sock.sendMessage(msg.key.remoteJid, { text: autoReplyText }, { quoted: msg });
          }
          continue;
        }

        const withoutPrefix = text.slice(prefix.length).trim();
        const [commandName, ...args] = withoutPrefix.split(/\s+/);

        const command = commands.get(commandName.toLowerCase());

        if (!command) {
          continue;
        }

if (workType === 'private' && !msg.key.fromMe) {
  const { isSudo } = require('../utils/isSudo');
  if (!isSudo(msg)) {
    continue;
  }
}

        // Timeout de sécurité : une commande qui reste bloquée (requête réseau
        // sans réponse, téléchargement figé...) ne doit jamais empêcher le
        // traitement des messages suivants du même lot.
        let commandTimer;
        try {
          await Promise.race([
            command.execute(sock, msg, args, commands),
            new Promise((_, reject) => {
              commandTimer = setTimeout(
                () => reject(new Error(`Commande "${commandName}" interrompue (timeout ${COMMAND_TIMEOUT_MS / 1000}s)`)),
                COMMAND_TIMEOUT_MS
              );
            }),
          ]);
        } finally {
          clearTimeout(commandTimer);
        }
      } catch (error) {
        logger.error(`[messageHandler] Error processing message: ${error.message}`);
      }
    }
  });

  // ✏️ Modifications signalées via messages.update (Baileys récent).
  sock.ev.on('messages.update', async (updates) => {
    for (const item of updates || []) {
      try {
        const { key, update } = item || {};
        if (DEBUG_MSG && (update?.message || update?.messageStubType)) {
          logger.info(`[debug] update ${String(key?.remoteJid || '').split('@')[0]} updateKeys=${Object.keys(update || {}).join(',')} messageKeys=${Object.keys(update?.message || {}).join(',') || '-'} stub=${update?.messageStubType ?? '-'}`);
        }
        // 🗑️ Suppression signalée par messages.update (Baileys 7 : message=null + stub REVOKE).
        const REVOKE_STUB = proto.WebMessageInfo?.StubType?.REVOKE ?? 1;
        if (update?.messageStubType === REVOKE_STUB && update.message === null
          && key?.remoteJid && key.remoteJid !== 'status@broadcast') {
          await processRevoke(sock, { key }, key);
          continue;
        }
        const edited = update?.message?.editedMessage?.message
          || update?.message?.protocolMessage?.editedMessage;
        if (!edited || !key?.remoteJid) continue;
        await processEdit(sock, { key }, key, edited);
      } catch (e) {
        logger.error(`[antiedit/update] ${e.message}`);
      }
    }
  });
}

module.exports = { registerMessageHandler };
