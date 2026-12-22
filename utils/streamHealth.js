'use strict';
/**
 * utils/streamHealth.js
 * ---------------------
 * 🩺 Santé du flux entrant : les statuts des contacts arrivent-ils jusqu'au bot ? (repris du bot de
 * référence, services/waStreamHealth.js — Baileys #2858, #2866, #2903, #2908)
 *
 * Depuis novembre 2026, WhatsApp livre les statuts des contacts comme un paquet `<status>` de TÊTE DE FLUX
 * (et non plus comme un `<message>`), sous DEUX formes :
 *   • « diffusion »          : from="status@broadcast", auteur en `participant` (statuts à audience restreinte) ;
 *   • « adressée à l'auteur » : from="<numéro ou LID du posteur>" (notamment les statuts VISIBLES PAR TOUS).
 *
 * Ce que fait la bibliothèque (vérifié dans le code installé) :
 *   • versions rc : aucun gestionnaire → le paquet n'est jamais acquitté → le serveur coupe le flux
 *     (~50 min) et certaines reconnexions reviennent « ouvertes mais sourdes » (aucun message entrant) ;
 *   • 7.x : gestionnaire présent, MAIS la forme « adressée à l'auteur » est REFUSÉE (NACK ParsingError) sans
 *     être lue → aucun `messages.upsert` → ni vue automatique, ni réaction (.statusreact), ni
 *     antideleteStatus sur ces statuts.
 *
 * Ce module s'adapte à la version installée :
 *   • forme « diffusion » (ou groupe/newsletter) : on laisse la bibliothèque faire, rien n'est changé ;
 *   • forme « adressée à l'auteur » avec contenu chiffré (`<enc>`) : on acquitte puis on présente le paquet
 *     au pipeline de messages (`CB:message`) comme un message de status@broadcast, auteur en `participant` :
 *     la bibliothèque le déchiffre et le remonte en `messages.upsert` ;
 *   • autres cas sans contenu : acquittement à sec (le flux ne se bloque jamais) ;
 *   • versions rc seulement : vidange de la file hors-ligne (#2960) — les 7.x le font déjà.
 *
 * Réglage : STREAM_ACKS=0 (variable d'environnement) désactive tout ; rien d'autre à configurer.
 */

const logger = require('./logger');

const BUILD = 'flux-1';
const ROUTE_TTL_MS = 5 * 60 * 1000;
const OFFLINE_DRAIN_MS = 2500;
const OFFLINE_DRAIN_MAX = 40;

const disabled = () => /^(0|false|off)$/i.test(String(process.env.STREAM_ACKS || '').trim());

/** Version installée de la bibliothèque (« 7.2.2 », « 7.0.0-rc14 »…). */
function libraryVersion() {
  try {
    // eslint-disable-next-line global-require
    return require('@whiskeysockets/baileys/package.json').version || '?';
  } catch (_) {
    return '?';
  }
}

/** JID → forme utilisateur (sans :appareil). */
function normJid(jid) {
  const raw = String(jid || '');
  return raw ? raw.replace(/:\d+@/, '@') : '';
}

function ownJids(sock) {
  return [...new Set([normJid(sock?.user?.id), normJid(sock?.user?.lid), normJid(sock?.authState?.creds?.me?.lid)].filter(Boolean))];
}

/** `<enc>` n'importe où dans l'arbre (les statuts « visibles par tous » l'encapsulent dans des <list>/<collection>). */
function hasEnc(content) {
  if (!Array.isArray(content)) return false;
  for (const child of content) {
    if (child?.tag === 'enc') return true;
    if (hasEnc(child?.content)) return true;
  }
  return false;
}

/** Forme que la bibliothèque sait déjà traiter : diffusion, groupe ou newsletter. */
function isHandledByLibrary(node) {
  const from = String(node?.attrs?.from || '');
  return from === 'status@broadcast' || from.endsWith('@g.us') || from.endsWith('@newsletter');
}

function ackBuilder() {
  try {
    // eslint-disable-next-line global-require
    return require('@whiskeysockets/baileys/lib/Utils/stanza-ack.js');
  } catch (_) {
    return null;
  }
}

/**
 * Installe le pont sur un socket (idempotent). À appeler juste après makeWASocket, AVANT la connexion :
 * la bibliothèque a déjà posé ses propres gestionnaires, ce qui nous permet de les détecter.
 */
function install(sock) {
  if (!sock || disabled()) return sock;
  if (typeof sock.ws?.on !== 'function' || typeof sock.sendNode !== 'function') return sock;
  if (sock.__streamHealth) return sock;

  const version = libraryVersion();
  const isRc = /-rc/i.test(version);
  const state = { version, acks: 0, routed: 0, failures: 0, batches: 0 };
  const builders = ackBuilder();

  const ackNode = async (node) => {
    if (!builders?.buildAckStanza) return false;
    const stanza = builders.buildAckStanza(node, undefined, sock.user?.id);
    // On n'acquitte qu'avec la classe attendue pour ce tag : jamais d'ack « au hasard ».
    if (stanza?.tag !== 'ack' || stanza.attrs?.class !== node.tag) return false;
    await sock.sendNode(stanza);
    return true;
  };

  // Gestionnaires `CB:status` déjà posés par la bibliothèque (vide sur les versions rc).
  const libraryListeners = typeof sock.ws.listeners === 'function' ? [...sock.ws.listeners('CB:status')] : [];
  for (const listener of libraryListeners) sock.ws.removeListener('CB:status', listener);

  const routedIds = new Map();
  function routeStatusNode(node) {
    const id = String(node?.attrs?.id || '');
    if (id) {
      const now = Date.now();
      for (const [seen, at] of routedIds) if (now - at > ROUTE_TTL_MS) routedIds.delete(seen);
      if (routedIds.has(id)) return false; // re-livraison déjà routée
      routedIds.set(id, now);
    }
    const attrs = { ...(node.attrs || {}) };
    const from = String(attrs.from || '');
    // Statut de GROUPE (from = jid du groupe) : il garde son groupe, seul le tag devient « message ».
    if (from.endsWith('@g.us')) {
      for (const key of Object.keys(attrs)) if (attrs[key] === undefined) delete attrs[key];
      sock.ws.emit('CB:message', { ...node, tag: 'message', attrs });
      return true;
    }
    const author = attrs.participant || (from && from !== 'status@broadcast' ? from : null);
    // Notre PROPRE statut revenu en <status> : acquitté à sec, jamais routé (se voir/se liker n'a aucun sens).
    if (author && ownJids(sock).includes(normJid(author))) return false;
    if (author) attrs.participant = author;
    else delete attrs.participant;
    for (const key of Object.keys(attrs)) if (attrs[key] === undefined) delete attrs[key];
    sock.ws.emit('CB:message', { ...node, tag: 'message', attrs: { ...attrs, from: 'status@broadcast' } });
    return true;
  }

  sock.ws.on('CB:status', (node) => {
    // 1) Forme que la bibliothèque traite déjà : on lui rend la main, comportement inchangé.
    if (libraryListeners.length && isHandledByLibrary(node)) {
      for (const listener of libraryListeners) {
        try { listener(node); } catch (error) { logger.warn(`[flux] gestionnaire de la bibliothèque : ${error.message}`); }
      }
      return;
    }
    // 2) Forme « adressée à l'auteur » (ou version rc sans gestionnaire) avec contenu : ack, puis routage.
    if (node?.tag === 'status' && hasEnc(node.content)) {
      try { void ackNode(node).catch(() => {}); } catch (_) { /* sans importance */ }
      try {
        if (routeStatusNode(node)) {
          state.routed += 1;
          logger.debug?.(`[flux] 📡 <status> routé vers le pipeline de messages (${state.routed} au total, id ${node?.attrs?.id || '?'}).`);
        }
      } catch (error) {
        state.failures += 1;
        logger.warn(`[flux] routage <status> impossible : ${error.message}`);
      }
      return;
    }
    // 3) Sans contenu : acquittement à sec (le flux ne doit jamais se bloquer).
    ackNode(node)
      .then((sent) => { if (sent) state.acks += 1; })
      .catch((error) => {
        state.failures += 1;
        logger.warn(`[flux] ack <status> impossible (${state.failures} échecs) : ${error.message}`);
      });
  });

  // Vidange de la file hors-ligne (#2960) : les versions rc n'en demandent qu'un lot ; les 7.x le font déjà.
  if (isRc) {
    let draining = false;
    sock.ws.on('CB:ib,,offline_preview', () => {
      if (draining) return;
      draining = true;
      const done = () => {
        draining = false;
        if (state.batches) logger.info(`[flux] 📥 file hors-ligne vidée (${state.batches} lot(s)).`);
      };
      sock.ws.once?.('CB:ib,,offline', done);
      (async () => {
        let tries = 0;
        while (draining && tries < OFFLINE_DRAIN_MAX) {
          await new Promise((resolve) => setTimeout(resolve, OFFLINE_DRAIN_MS));
          if (!draining) return;
          tries += 1;
          try {
            await sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] });
            state.batches += 1;
          } catch (error) {
            logger.warn(`[flux] demande de lot impossible : ${error.message}`);
            break;
          }
        }
        draining = false;
      })();
    });
  }

  sock.__streamHealth = state;
  logger.info(`[flux] 🩺 pont <status> installé (${BUILD}) — bibliothèque ${version}`
    + `${libraryListeners.length ? ' : gestionnaire d\'origine conservé pour la forme diffusion' : ' : aucun gestionnaire d\'origine (version rc)'}`
    + `${isRc ? ', vidange hors-ligne active' : ''}.`);
  return sock;
}

module.exports = { install, libraryVersion, BUILD, _hasEnc: hasEnc, _isHandledByLibrary: isHandledByLibrary };
