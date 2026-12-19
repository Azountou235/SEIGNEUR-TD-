'use strict';
/**
 * utils/statusAudience.js
 * -----------------------
 * Qui voit un statut publié par le bot ? Les VRAIS contacts du numéro, selon le réglage de
 * confidentialité du statut de WhatsApp (Paramètres › Confidentialité › Statut) :
 *
 *   • « Mes contacts »                    → tous les contacts enregistrés ;
 *   • « Mes contacts, sauf… »             → les contacts enregistrés moins la liste d'exclusion ;
 *   • « Partager uniquement avec… »       → seulement la liste choisie (idem amis proches / liste perso).
 *
 * Avant : la liste venait de `sock.store.contacts` (inexistant avec la bibliothèque officielle) puis, à
 * défaut, de TOUS les membres de TOUS les groupes du bot (des inconnus). D'où « visible par 385 contact(s) ».
 *
 * D'où viennent les infos (vérifié dans Baileys 7.2.2) : WhatsApp synchronise les contacts enregistrés
 * (`contactAction` → événement `contacts.upsert`, avec `name`) et le réglage du statut (`statusPrivacy`
 * → événement `settings.update`) par la synchronisation d'état d'application. Ce module écoute ces
 * événements, garde le résultat PAR SESSION dans sessions/<numéro>/status-audience.json, et peut
 * forcer une resynchronisation complète (`forceSync`) quand rien n'est encore connu.
 */

const fs = require('fs');
const path = require('path');
const baileys = require('@whiskeysockets/baileys');
const logger = require('./logger');

const SESSIONS_DIR = path.join(__dirname, '..', 'sessions');
const FILE_NAME = 'status-audience.json';
const CHUNK_SIZE = 500; // un statut = au plus 500 destinataires (au-delà, WhatsApp peut le distribuer à personne)
const SYNC_TIMEOUT_MS = 60 * 1000;

// StatusPrivacyAction.StatusDistributionMode (vérifié dans le protobuf de Baileys 7.2.2)
const MODE = { ALLOW_LIST: 0, DENY_LIST: 1, CONTACTS: 2, CLOSE_FRIENDS: 3, CUSTOM_LIST: 4 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isPn = (jid) => /^\d+@s\.whatsapp\.net$/.test(jid);
const isLid = (jid) => /^\d+@lid$/.test(jid);

/** « 23566123456:7@s.whatsapp.net » → « 23566123456@s.whatsapp.net » (sans suffixe d'appareil). */
function normalize(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let jid = raw.replace(/:\d+@/, '@').trim().toLowerCase();
  if (jid.endsWith('@hosted.lid')) jid = jid.replace('@hosted.lid', '@lid');
  if (jid.endsWith('@hosted')) jid = `${jid.split('@')[0]}@s.whatsapp.net`;
  return isPn(jid) || isLid(jid) ? jid : null;
}

// ─────────────────────────────────────────────────────────────────────────
// État par session
// ─────────────────────────────────────────────────────────────────────────

const states = new Map(); // sessionId -> état

function emptyState() {
  return {
    contacts: new Map(), // clé (pn sinon lid) -> { pn, lid, name }
    lidToPn: new Map(),
    pnToLid: new Map(),
    privacy: null,       // { mode, users: Set(jid) } — null tant que le réglage n'a pas été lu
    syncedAt: 0,         // dernière synchronisation complète réussie (ms)
    timer: null,
  };
}

function stateFor(sessionId) {
  const id = String(sessionId || 'inconnue');
  if (!states.has(id)) states.set(id, emptyState());
  return states.get(id);
}

function fileOf(sessionId) {
  return path.join(SESSIONS_DIR, String(sessionId), FILE_NAME);
}

function load(sessionId) {
  const state = stateFor(sessionId);
  try {
    const data = JSON.parse(fs.readFileSync(fileOf(sessionId), 'utf8'));
    // Les contacts sont enregistrés sous la forme { pn, lid, name } : on les remet au format des événements.
    for (const c of data.contacts || []) {
      rememberContact(state, { id: c.pn || c.lid, phoneNumber: c.pn, lid: c.lid, name: c.name });
    }
    for (const [lid, pn] of data.links || []) link(state, lid, pn);
    if (data.privacy && Number.isInteger(data.privacy.mode)) {
      state.privacy = { mode: data.privacy.mode, users: new Set(data.privacy.users || []) };
    }
    state.syncedAt = Number(data.syncedAt) || 0;
  } catch (_) {
    // premier démarrage : rien d'enregistré
  }
}

function save(sessionId) {
  const state = stateFor(sessionId);
  clearTimeout(state.timer);
  state.timer = null;
  try {
    fs.mkdirSync(path.dirname(fileOf(sessionId)), { recursive: true });
    const data = {
      syncedAt: state.syncedAt,
      privacy: state.privacy ? { mode: state.privacy.mode, users: [...state.privacy.users] } : null,
      contacts: [...state.contacts.values()],
      links: [...state.lidToPn.entries()],
    };
    fs.writeFileSync(fileOf(sessionId), JSON.stringify(data));
  } catch (error) {
    logger.warn(`[audience-statut] enregistrement impossible (${error.message})`);
  }
}

function saveSoon(sessionId) {
  const state = stateFor(sessionId);
  if (state.timer) return;
  state.timer = setTimeout(() => save(sessionId), 3000);
  state.timer.unref?.();
}

function link(state, lidRaw, pnRaw) {
  const lid = normalize(lidRaw);
  const pn = normalize(pnRaw);
  if (lid && pn && isLid(lid) && isPn(pn)) {
    state.lidToPn.set(lid, pn);
    state.pnToLid.set(pn, lid);
  }
}

/** Mémorise un contact ENREGISTRÉ (un contact synchronisé porte `name` ; un simple pseudo n'en porte pas). */
function rememberContact(state, c) {
  if (!c || !c.name) return false;
  const id = normalize(c.id);
  const pn = normalize(c.phoneNumber) || (id && isPn(id) ? id : null);
  const lid = normalize(c.lid) || (id && isLid(id) ? id : null);
  const key = pn || lid;
  if (!key) return false;
  const known = state.contacts.get(key) || {};
  state.contacts.set(key, { pn: pn || known.pn || null, lid: lid || known.lid || null, name: String(c.name) });
  if (pn && lid) link(state, lid, pn);
  return true;
}

// ─────────────────────────────────────────────────────────────────────────
// Écoute des événements (appelé par sessionManager à chaque création de socket)
// ─────────────────────────────────────────────────────────────────────────

function attach(sock, sessionId) {
  const state = stateFor(sessionId);
  if (!state.contacts.size && !state.privacy) load(sessionId);
  sock.__statusAudienceId = String(sessionId);

  sock.ev.on('contacts.upsert', (list) => {
    let changed = false;
    for (const c of list || []) if (rememberContact(state, c)) changed = true;
    if (changed) saveSoon(sessionId);
  });

  sock.ev.on('lid-mapping.update', (m) => {
    link(state, m?.lid, m?.pn);
  });

  sock.ev.on('settings.update', (update) => {
    if (update?.setting !== 'statusPrivacy') return;
    const value = update.value || {};
    const users = new Set();
    for (const jid of value.userJid || []) {
      const n = normalize(jid);
      if (n) users.add(n);
    }
    // Liste personnalisée : on prend aussi les utilisateurs des listes déclarées.
    for (const list of value.customLists || []) {
      for (const jid of list?.userJid || list?.users || []) {
        const n = normalize(jid);
        if (n) users.add(n);
      }
    }
    state.privacy = { mode: Number.isInteger(value.mode) ? value.mode : MODE.CONTACTS, users };
    saveSoon(sessionId);
    logger.info(`[audience-statut] réglage du statut reçu : ${modeLabel(state.privacy.mode)} (${users.size} numéro(s))`);
  });
}

function modeLabel(mode) {
  switch (mode) {
    case MODE.CONTACTS: return 'Mes contacts';
    case MODE.DENY_LIST: return 'Mes contacts, sauf…';
    case MODE.ALLOW_LIST: return 'Partager uniquement avec…';
    case MODE.CLOSE_FRIENDS: return 'Amis proches';
    case MODE.CUSTOM_LIST: return 'Liste personnalisée';
    default: return `mode ${mode}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Synchronisation forcée
// ─────────────────────────────────────────────────────────────────────────

/**
 * Redemande à WhatsApp l'état complet (contacts + réglage du statut), comme après une première liaison.
 * On remet à zéro les versions d'état d'application pour obtenir un instantané complet, puis la
 * bibliothèque rejoue tout et émet `contacts.upsert` / `settings.update`.
 */
async function forceSync(sock, { timeoutMs = SYNC_TIMEOUT_MS } = {}) {
  const sessionId = sock.__statusAudienceId || sock.__sessionId;
  const state = stateFor(sessionId);
  if (typeof sock.resyncAppState !== 'function' || !sock.authState?.keys) {
    throw new Error('cette version de la bibliothèque ne permet pas la resynchronisation des contacts');
  }
  const names = baileys.ALL_WA_PATCH_NAMES || ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'];

  const reset = {};
  for (const name of names) reset[name] = null;
  await sock.authState.keys.set({ 'app-state-sync-version': reset });

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`resynchronisation trop longue (> ${Math.round(timeoutMs / 1000)} s)`)), timeoutMs);
  });
  try {
    await Promise.race([sock.resyncAppState(names, true), timeout]);
  } finally {
    clearTimeout(timer);
  }
  await sleep(1500); // laisse passer les derniers événements émis par la synchronisation
  state.syncedAt = Date.now();
  save(sessionId);
  logger.info(`[audience-statut] [${sessionId}] resynchronisation terminée : ${state.contacts.size} contact(s), réglage ${state.privacy ? modeLabel(state.privacy.mode) : 'par défaut'}`);
  return summary(sock);
}

/** Pas encore synchronisé (ou aucun contact) → tente une resynchronisation. Retourne true si on a des contacts ensuite. */
async function ensureData(sock) {
  const sessionId = sock.__statusAudienceId || sock.__sessionId;
  const state = stateFor(sessionId);
  // Déjà synchronisé et des contacts connus : rien à faire.
  if (state.syncedAt && state.contacts.size > 0) return true;
  try {
    await forceSync(sock);
  } catch (error) {
    logger.warn(`[audience-statut] [${sessionId}] resynchronisation impossible : ${error.message}`);
  }
  return state.contacts.size > 0;
}

// ─────────────────────────────────────────────────────────────────────────
// Construction de l'audience
// ─────────────────────────────────────────────────────────────────────────

/** Les identifiants propres du bot (pour que ses autres appareils voient le statut). */
function ownJids(sock) {
  return [normalize(sock?.user?.id), normalize(sock?.user?.lid)].filter(Boolean);
}

async function toPn(sock, state, jid) {
  if (isPn(jid)) return jid;
  const mapped = state.lidToPn.get(jid);
  if (mapped) return mapped;
  try {
    const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(jid);
    const n = normalize(pn);
    if (n && isPn(n)) {
      state.lidToPn.set(jid, n);
      return n;
    }
  } catch (_) {
    // pas de correspondance connue
  }
  return null;
}

/**
 * L'audience réelle d'un statut.
 * @param {object} sock
 * @param {{manual?: string[]}} options  numéros imposés (.setstatusviewers) : ils remplacent tout le reste
 * @returns {{known:boolean, mode:string, label:string, pn:string[], lid:string[], total:number,
 *            contacts:number, excluded:number}}
 */
async function buildAudience(sock, { manual = [] } = {}) {
  const sessionId = sock.__statusAudienceId || sock.__sessionId;
  const state = stateFor(sessionId);
  const own = ownJids(sock);
  const pn = new Set();
  const lid = new Set();
  const add = (jid) => {
    if (!jid) return;
    if (isPn(jid)) pn.add(jid);
    else if (isLid(jid)) lid.add(jid);
  };

  // 1) Liste imposée à la main (.setstatusviewers) : prioritaire
  const manualJids = (manual || [])
    .map((n) => String(n).trim())
    .map((n) => (n.includes('@') ? normalize(n) : normalize(`${n.replace(/\D/g, '')}@s.whatsapp.net`)))
    .filter(Boolean);
  if (manualJids.length) {
    manualJids.forEach(add);
    own.forEach(add);
    return result({ known: true, mode: 'manuel', label: 'liste imposée (.setstatusviewers)', pn, lid, contacts: manualJids.length, excluded: 0, own });
  }

  // 2) Réglage de confidentialité du statut + contacts enregistrés
  // On ne devine JAMAIS : sans réglage lu ni synchronisation complète, on ne sait pas si le réglage réel est
  // « Mes contacts » ou « Partager uniquement avec… » — publier à tous les contacts pourrait montrer le statut
  // à des gens qui ne doivent pas le voir.
  if (!state.privacy && !state.syncedAt) {
    own.forEach(add);
    return result({ known: false, mode: 'inconnu', label: 'réglage du statut non lu (synchronisation à faire)', pn, lid, contacts: state.contacts.size, excluded: 0, own });
  }
  const listOnly = state.privacy && state.privacy.mode !== MODE.CONTACTS && state.privacy.mode !== MODE.DENY_LIST;
  if (!state.contacts.size && !listOnly) {
    own.forEach(add);
    return result({ known: false, mode: 'inconnu', label: 'aucun contact enregistré trouvé', pn, lid, contacts: 0, excluded: 0, own });
  }

  // Sans réglage lu APRÈS une synchronisation complète : WhatsApp ne synchronise `statusPrivacy` que si
  // l'utilisateur l'a modifié — son absence veut dire « Mes contacts » (valeur par défaut).
  const privacy = state.privacy || { mode: MODE.CONTACTS, users: new Set() };
  const listed = [...privacy.users];

  const saved = [...state.contacts.values()];
  const withPn = async (c) => c.pn || (c.lid ? toPn(sock, state, c.lid) : null);
  let excluded = 0;
  let label = modeLabel(privacy.mode);
  let mode = 'contacts';

  if (privacy.mode === MODE.CONTACTS || privacy.mode === MODE.DENY_LIST) {
    // Contacts enregistrés, moins la liste d'exclusion
    const denied = new Set();
    if (privacy.mode === MODE.DENY_LIST) {
      for (const jid of listed) {
        denied.add(jid);
        const mapped = isLid(jid) ? state.lidToPn.get(jid) : state.pnToLid.get(jid);
        if (mapped) denied.add(mapped);
      }
      mode = 'sauf';
    }
    for (const c of saved) {
      if ((c.pn && denied.has(c.pn)) || (c.lid && denied.has(c.lid))) {
        excluded += 1;
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const number = await withPn(c);
      if (number) add(number);
      else if (c.lid) add(c.lid); // contact sans numéro connu : adressé par son LID
    }
  } else {
    // « Partager uniquement avec… », amis proches, liste personnalisée : la liste choisie seulement
    mode = 'seulement';
    for (const jid of listed) {
      // eslint-disable-next-line no-await-in-loop
      const number = isPn(jid) ? jid : await toPn(sock, state, jid);
      if (number) add(number);
      else add(jid);
    }
  }

  own.forEach(add);
  return result({ known: true, mode, label, pn, lid, contacts: saved.length, excluded, own });
}

function result({ known, mode, label, pn, lid, contacts, excluded, own = [] }) {
  const ownSet = new Set(own);
  const ownCount = [...pn, ...lid].filter((jid) => ownSet.has(jid)).length;
  return {
    known, mode, label,
    pn: [...pn], lid: [...lid],
    total: pn.size + lid.size,   // identifiants dans la liste d'envoi (le bot compris)
    ownCount,                    // dont ceux du bot lui-même
    people: pn.size + lid.size - ownCount, // les VRAIES personnes qui verront le statut
    contacts, excluded,
  };
}

/** Résumé lisible (commande .statusaudience). */
function summary(sock) {
  const sessionId = sock.__statusAudienceId || sock.__sessionId;
  const state = stateFor(sessionId);
  return {
    contacts: state.contacts.size,
    privacy: state.privacy ? modeLabel(state.privacy.mode) : (state.syncedAt ? 'Mes contacts (défaut)' : 'inconnu'),
    listed: state.privacy ? state.privacy.users.size : 0,
    syncedAt: state.syncedAt,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Publication
// ─────────────────────────────────────────────────────────────────────────

function chunks(list, size = CHUNK_SIZE) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Publie un statut pour l'audience. Numéros d'abord (comme les applications officielles), puis les
 * contacts connus seulement par leur LID. Chaque tranche de 500 part comme son propre statut.
 * @returns {{ ok: boolean, count: number, sent: Array<{key, list}>, error?: string }}
 */
async function publish(sock, content, audience, options = {}) {
  const sent = [];
  let lastError = null;
  const attempts = [];
  if (audience.pn.length) attempts.push({ list: audience.pn, extra: {} });
  if (audience.lid.length) attempts.push({ list: audience.lid, extra: { additionalAttributes: { addressing_mode: 'lid' } } });

  for (const attempt of attempts) {
    for (const part of chunks(attempt.list)) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const message = await sock.sendMessage('status@broadcast', content, {
          ...options,
          ...attempt.extra,
          statusJidList: part,
        });
        if (message?.key?.id) sent.push({ key: message.key, list: part });
        else lastError = 'identifiant du statut introuvable';
      } catch (error) {
        lastError = error.message;
        logger.warn(`[audience-statut] tranche de ${part.length} destinataire(s) refusée : ${error.message}`);
      }
    }
  }
  const count = sent.reduce((n, s) => n + s.list.length, 0);
  return { ok: sent.length > 0, count, sent, ...(lastError ? { error: lastError } : {}) };
}

module.exports = {
  MODE,
  attach,
  buildAudience,
  ensureData,
  forceSync,
  summary,
  publish,
  modeLabel,
  normalize,
  _stateFor: stateFor,
};
