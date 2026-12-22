'use strict';
/**
 * utils/antiGroupStatus.js
 * ------------------------
 * .antigroupstatus — modération des STATUTS DE GROUPE (statuts publiés dans un groupe par un membre).
 * Logique reprise du code d'un bot qui fonctionne, adaptée à ce bot (réglage par groupe `antigs`).
 *
 * Forme réelle d'un statut de groupe reçu : il arrive avec remoteJid = « status@broadcast », l'auteur en
 * `participant` et l'enveloppe `groupStatusMessageV2` — SANS indiquer le groupe. On retrouve donc le(s)
 * groupe(s) en cherchant l'auteur parmi les membres des groupes du bot (cache de 5 minutes) et on applique
 * le réglage `antigs` (off | delete | warn | kick) de chaque groupe où l'auteur est simple membre et où le
 * bot est admin. Les admins du groupe et le propriétaire sont exemptés.
 *
 * (L'autre forme — le statut dans le chat même du groupe — est gérée par events/messages.js avec les
 * protections antiphoto, antivideo…)
 */

const logger = require('./logger');

const GROUPS_TTL_MS = 5 * 60 * 1000;
const SEEN_MAX = 200;

const groupsCache = new WeakMap(); // sock -> { ts, data }
const seenByStock = new WeakMap(); // sock -> Set d'identifiants de statuts déjà traités

const num = (jid) => (jid ? String(jid).split('@')[0].split(':')[0] : '');

/** Le message est-il un statut de groupe (enveloppe groupStatusMessageV2 / groupStatusMessage) ? */
function isGroupStatusPost(message) {
  if (!message || typeof message !== 'object') return false;
  const candidates = [
    message,
    message.ephemeralMessage?.message,
    message.viewOnceMessage?.message,
    message.viewOnceMessageV2?.message,
    message.documentWithCaptionMessage?.message,
  ];
  return candidates.some((m) => m && typeof m === 'object' && (m.groupStatusMessageV2?.message || m.groupStatusMessage?.message));
}

function wrapperOf(message) {
  const candidates = [
    message,
    message?.ephemeralMessage?.message,
    message?.viewOnceMessage?.message,
    message?.viewOnceMessageV2?.message,
    message?.documentWithCaptionMessage?.message,
  ];
  for (const m of candidates) {
    const w = m?.groupStatusMessageV2 || m?.groupStatusMessage;
    if (w?.message) return w;
  }
  return null;
}

async function groupsOf(sock) {
  const now = Date.now();
  const cached = groupsCache.get(sock);
  if (cached && now - cached.ts < GROUPS_TTL_MS) return cached.data;
  let data = {};
  try {
    data = await sock.groupFetchAllParticipating();
  } catch (error) {
    logger.warn(`[antigroupstatus] liste des groupes indisponible (${error.message})`);
    data = cached?.data || {};
  }
  groupsCache.set(sock, { ts: now, data });
  return data;
}

/** Suppression d'un statut de groupe : dans le groupe ET sur la diffusion des statuts (les deux sont utiles). */
async function deleteStatus(sock, groupJid, statusId, author) {
  try {
    await sock.sendMessage(groupJid, { delete: { remoteJid: groupJid, fromMe: false, id: statusId, participant: author } });
  } catch (error) {
    logger.debug?.(`[antigroupstatus] suppression dans le groupe : ${error.message}`);
  }
  try {
    await sock.sendMessage(
      'status@broadcast',
      { delete: { remoteJid: 'status@broadcast', fromMe: false, id: statusId, participant: author } },
      { statusJidList: [author] },
    );
  } catch (error) {
    logger.debug?.(`[antigroupstatus] suppression sur la diffusion : ${error.message}`);
  }
}

async function moderate(sock, groupJid, memberJid, statusId, author, mode) {
  const label = '🚫 Statut de groupe non autorisé —';
  const tag = `@${num(memberJid)}`;
  await deleteStatus(sock, groupJid, statusId, author);

  if (mode === 'kick') {
    try {
      await sock.groupParticipantsUpdate(groupJid, [memberJid], 'remove');
      await sock.sendMessage(groupJid, { text: `${label} ${tag} expulsé.`, mentions: [memberJid] });
    } catch (error) {
      logger.error(`[antigroupstatus] expulsion impossible : ${error.message}`);
    }
    return;
  }

  if (mode === 'warn') {
    const { addWarning, resetWarnings } = require('./warnings');
    const count = addWarning(groupJid, memberJid);
    if (count >= 3) {
      resetWarnings(groupJid, memberJid);
      try {
        await sock.groupParticipantsUpdate(groupJid, [memberJid], 'remove');
        await sock.sendMessage(groupJid, { text: `${label} ${tag} expulsé après 3 avertissements.`, mentions: [memberJid] });
      } catch (error) {
        logger.error(`[antigroupstatus] expulsion après avertissements impossible : ${error.message}`);
      }
    } else {
      await sock.sendMessage(groupJid, {
        text: `${label} supprimé.\n*Utilisateur :* ${tag}\n*Avertissement :* ${count}\n*Restant :* ${3 - count}`,
        mentions: [memberJid],
      }).catch(() => {});
    }
    return;
  }

  // delete
  await sock.sendMessage(groupJid, { text: `${label} ${tag} : statut de groupe supprimé.`, mentions: [memberJid] }).catch(() => {});
}

/**
 * Traite un statut de groupe reçu sur status@broadcast.
 * @returns {Promise<number>} le nombre de groupes où une action a été appliquée
 */
async function handle(sock, msg) {
  if (!msg?.key || msg.key.fromMe) return 0;
  const wrapper = wrapperOf(msg.message);
  if (!wrapper) return 0;

  // Dédoublonnage : une re-livraison du même statut ne doit pas être traitée deux fois.
  if (!seenByStock.has(sock)) seenByStock.set(sock, new Set());
  const seen = seenByStock.get(sock);
  const statusId = msg.key.id;
  if (!statusId || seen.has(statusId)) return 0;
  seen.add(statusId);
  if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);

  // L'auteur : participant (peut être un LID) + toutes ses variantes connues.
  const author = msg.key.participant
    || msg.key.participantAlt
    || msg.key.participantPn
    || wrapper.contextInfo?.statusAttributions?.[0]?.groupStatus?.authorJid
    || null;
  if (!author) return 0;
  const authorNumbers = new Set([
    num(author), num(msg.key.participantAlt), num(msg.key.participantPn),
    num(wrapper.contextInfo?.statusAttributions?.[0]?.groupStatus?.authorJid),
  ].filter(Boolean));

  // Le propriétaire et le bot lui-même ne sont jamais modérés.
  const settingsStore = require('./settingsStore');
  const config = require('../config/config');
  const ownerNumber = settingsStore.get('ownerNumber', config.ownerNumber);
  const myNumbers = new Set([num(sock.user?.id), num(sock.user?.lid)].filter(Boolean));
  if ((ownerNumber && authorNumbers.has(String(ownerNumber))) || [...authorNumbers].some((n) => myNumbers.has(n))) return 0;

  const groupSettingsStore = require('./groupSettingsStore');
  const { isBotAdmin } = require('./isAdmin');
  const groups = await groupsOf(sock);
  let applied = 0;

  for (const groupJid of Object.keys(groups)) {
    const mode = groupSettingsStore.get(groupJid, 'antigs', 'off');
    if (!mode || mode === 'off') continue;

    const metadata = groups[groupJid] || {};
    const poster = (metadata.participants || []).find((p) => {
      const ids = [num(p.id), num(p.lid), num(p.phoneNumber), num(p.jid)].filter(Boolean);
      return ids.some((n) => authorNumbers.has(n));
    });
    if (!poster || poster.admin) continue; // pas membre de ce groupe, ou admin : exempté
    // Propriétaire / bot : reconnus aussi par le VRAI numéro du membre retrouvé dans le groupe (l'auteur du
    // statut peut être annoncé par un LID qui ne ressemble pas à son numéro).
    const posterNumbers = [num(poster.id), num(poster.lid), num(poster.phoneNumber), num(poster.jid)].filter(Boolean);
    if ((ownerNumber && posterNumbers.includes(String(ownerNumber))) || posterNumbers.some((n) => myNumbers.has(n))) continue;
    if (!isBotAdmin(sock, metadata)) {
      logger.warn(`[antigroupstatus] le bot n'est pas admin du groupe ${metadata.subject || groupJid} : suppression impossible.`);
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await moderate(sock, groupJid, poster.id, statusId, author, mode);
    applied += 1;
  }
  return applied;
}

module.exports = { isGroupStatusPost, handle };
