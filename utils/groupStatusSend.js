'use strict';
/**
 * utils/groupStatusSend.js
 * ------------------------
 * Publier un STATUT DE GROUPE (groupStatusMessageV2) avec la bibliothèque Baileys OFFICIELLE, qui n'a pas
 * de méthode `sock.sendGroupStatus()` (elle n'existe que dans le fork d'origine). Repris du bot de référence.
 *
 * Le contenu doit être enveloppé dans `groupStatusMessageV2` (le secret de message appartient à
 * l'enveloppe externe) ET la stanza doit porter les nœuds
 * `<meta is_group_status="true" origin="group_status">` — sans eux le serveur peut acquitter l'envoi et
 * ne RIEN distribuer aux membres du groupe (Baileys #2903).
 *
 * 1. Baileys 7.x : prise en charge NATIVE (`sock.sendMessage(groupe, contenu, { groupStatus: true })`) — la
 *    bibliothèque enveloppe le contenu ET ajoute elle-même les nœuds meta : on n'ajoute rien (sinon ils
 *    seraient en double) ;
 * 2. versions rc (sans prise en charge native) : `generateWAMessage` prépare/chiffre le média, on enveloppe en
 *    groupStatusMessageV2 + messageSecret, et on relaie avec les nœuds meta — la forme exacte reçue
 *    par les téléphones (voie du bot de référence) ;
 * 3. repli : `sock.sendGroupStatus` de la bibliothèque, si elle existe.
 */

const { randomBytes } = require('crypto');
const logger = require('./logger');

/** Enveloppe de statut de groupe. */
function wrapGroupStatus(message, messageSecret = randomBytes(32)) {
  return {
    groupStatusMessageV2: { message },
    messageContextInfo: {
      ...message?.messageContextInfo,
      messageSecret,
    },
  };
}

/**
 * Publie un statut de groupe.
 * @param {object} sock      socket Baileys
 * @param {string} groupJid  jid @g.us du groupe
 * @param {object} content   { text } | { image… } | { video… } | { audio… }
 * @param {{backgroundColor?: number, font?: number}} [options]
 * @returns {Promise<object>} le message publié (clé incluse)
 */
async function sendGroupStatus(sock, groupJid, content, options = {}) {
  if (!String(groupJid || '').endsWith('@g.us')) {
    throw new Error('statut de groupe : jid @g.us requis');
  }
  if (!sock?.relayMessage) {
    throw new Error('socket sans relayMessage — session à relier');
  }

  const baileys = require('@whiskeysockets/baileys');

  // 1) Voie native (7.x) : `wrapGroupStatusMessage` n'existe que dans les versions qui savent le faire.
  if (typeof baileys.wrapGroupStatusMessage === 'function') {
    const sent = await sock.sendMessage(groupJid, content, {
      groupStatus: true,
      ...(options.backgroundColor !== undefined ? { backgroundColor: options.backgroundColor } : {}),
      ...(options.font !== undefined ? { font: options.font } : {}),
    });
    logger.debug?.(`[groupStatus] statut de groupe publié (voie native) sur ${groupJid}`);
    return sent;
  }

  const { generateWAMessage } = baileys;
  if (typeof generateWAMessage === 'function') {
    try {
      const full = await generateWAMessage(groupJid, content, {
        logger,
        userJid: sock.user?.id,
        upload: sock.waUploadToServer,
        ...(options.backgroundColor !== undefined ? { backgroundColor: options.backgroundColor } : {}),
        ...(options.font !== undefined ? { font: options.font } : {}),
      });
      if (!full?.message) throw new Error('contenu du statut de groupe vide');

      const wrapped = wrapGroupStatus(full.message);
      await sock.relayMessage(groupJid, wrapped, {
        messageId: full.key.id,
        additionalNodes: [
          { tag: 'meta', attrs: { is_group_status: 'true', origin: 'group_status' } },
        ],
      });
      logger.debug?.(`[groupStatus] statut de groupe publié sur ${groupJid} (${full.key.id})`);
      return full;
    } catch (error) {
      logger.warn(`[groupStatus] voie principale impossible (${error.message}) — repli bibliothèque`);
    }
  }

  // Repli : la fonction native de la bibliothèque (sans nos nœuds meta).
  if (typeof sock.sendGroupStatus === 'function') {
    return sock.sendGroupStatus(groupJid, content, options);
  }
  throw new Error('envoi de statut de groupe indisponible sur cette bibliothèque — mets à jour puis redémarre');
}

module.exports = { sendGroupStatus, wrapGroupStatus };
