// utils/statusSender.js — envoi fiable de statuts WhatsApp (perso + groupe).
//
// POURQUOI « publié, visible par 385 contacts » mais personne ne voit :
//  1. Depuis la migration LID, les contacts/participants arrivent en `@lid`.
//     Un filtre `@s.whatsapp.net` seul donne une liste incomplète/rejetée.
//  2. relayMessage fait une requête usync interne pour trouver les appareils ;
//     si elle échoue, le serveur « acquitte » le statut SANS le distribuer.
//     → on pré-chauffe nous-mêmes le cache d'appareils et on écoute les acks.
//  3. La liste doit être homogène (tout numéros OU tout LID), sinon ack 479.
//
// Statut de groupe : même technique que le bot de ton ami — enveloppe
// `groupStatusMessageV2` + nœud <meta is_group_status="true"> via relayMessage.
// Ça marche donc SANS sock.sendGroupStatus().
'use strict';

const { randomBytes } = require('crypto');
const settingsStore = require('./settingsStore');

function wa() {
  try { return require('@whiskeysockets/baileys'); } catch { /* repli */ }
  return require('@nyxcore/nyxcoresocket');
}

const isPn = (j) => /^\d+@s\.whatsapp\.net$/.test(j);
const isLid = (j) => /^\d+@lid$/.test(j);

function normalize(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let j = raw.replace(/:\d+@/, '@').trim().toLowerCase();
  if (j.endsWith('@hosted.lid')) j = j.replace('@hosted.lid', '@lid');
  if (j.endsWith('@hosted')) j = `${j.split('@')[0]}@s.whatsapp.net`;
  return isPn(j) || isLid(j) ? j : null;
}

// ───────────── Audience (paramètres de statut) ─────────────
// Lit la confidentialité du statut du compte ("contacts", "contact_blacklist",
// "allowlist"…) puis fusionne toutes les sources de contacts connues.
async function getStatusPrivacy(sock) {
  try {
    const p = await sock.fetchPrivacySettings?.(true);
    return p?.status || 'contacts';
  } catch { return 'contacts'; }
}

async function buildAudience(sock) {
  const set = new Set();
  const lids = new Set();
  const add = (raw) => {
    const j = normalize(raw);
    if (!j || set.has(j)) return;
    set.add(j);
    if (isLid(j)) lids.add(j);
  };

  // Le bot toujours (numéro + LID) pour que le owner voie son statut.
  add(sock.user?.id); add(sock.user?.lid); add(sock.authState?.creds?.me?.lid);

  const privacy = await getStatusPrivacy(sock);
  const manual = settingsStore.get('statusViewers', []);
  const manualJids = settingsStore.get('statusViewerJids', []);

  (Array.isArray(manual) ? manual : []).forEach((n) => {
    const v = String(n || '').trim();
    add(v.includes('@') ? v : `${v.replace(/\D/g, '')}@s.whatsapp.net`);
  });
  (Array.isArray(manualJids) ? manualJids : []).forEach(add);

  // Liste manuelle présente = elle fait foi (tes « contacts autorisés »).
  const hasManual = (Array.isArray(manual) && manual.length) || (Array.isArray(manualJids) && manualJids.length);
  if (!hasManual) {
    const contacts = sock.store?.contacts;
    if (contacts && typeof contacts === 'object') {
      for (const c of Object.values(contacts)) { add(c?.id); add(c?.phoneNumber); add(c?.lid); }
    }
    // Sans contacts connus : membres des groupes du bot.
    if (set.size <= 3) {
      try {
        const groups = await sock.groupFetchAllParticipating();
        for (const g of Object.values(groups || {})) {
          for (const p of g.participants || []) { add(p.id); add(p.jid); add(p.lid); add(p.phoneNumber || p.pn); }
        }
      } catch { /* source optionnelle */ }
    }
  }

  // LID -> numéro via le mapping signal (budget 5 s).
  const mapping = sock.signalRepository?.lidMapping;
  if (typeof mapping?.getPNForLID === 'function' && lids.size && lids.size <= 1500) {
    const res = await Promise.race([
      Promise.allSettled([...lids].map((l) => mapping.getPNForLID(l))),
      new Promise((r) => setTimeout(() => r(null), 5000)),
    ]);
    (res || []).forEach((r) => { if (r.status === 'fulfilled' && r.value) add(r.value); });
  }

  return { jids: [...set], privacy, manual: hasManual };
}

// Sépare en formes homogènes. Forme « numéros » = celle de l'app officielle,
// essayée EN PREMIER (on ne convertit plus les numéros en LID avant l'essai).
async function splitForms(sock, jids) {
  const pns = []; const lids = []; const seenP = new Set(); const seenL = new Set();
  const addP = (j) => { if (j && !seenP.has(j)) { seenP.add(j); pns.push(j); } };
  const addL = (j) => { if (j && !seenL.has(j)) { seenL.add(j); lids.push(j); } };
  const mapping = sock.signalRepository?.lidMapping;
  for (const j of jids) { if (isLid(j)) addL(j); else if (isPn(j)) addP(j); }
  if (typeof mapping?.getLIDForPN === 'function' && pns.length && pns.length <= 1500) {
    const res = await Promise.race([
      Promise.allSettled(pns.map(async (pn) => normalize(await mapping.getLIDForPN(pn)))),
      new Promise((r) => setTimeout(() => r(null), 5000)),
    ]);
    (res || []).forEach((r) => { if (r.status === 'fulfilled' && r.value) addL(r.value); });
  }
  return { pns, lids };
}

// Pré-chauffe le cache d'appareils et ne garde que les viewers joignables.
async function reachable(sock, jids) {
  const { USyncQuery, USyncUser, extractDeviceJids } = wa();
  if (!USyncQuery || typeof sock.executeUSyncQuery !== 'function') return { ok: false, set: null };
  const byUser = new Map();
  const me = sock.user?.id;
  const meLid = sock.authState?.creds?.me?.lid || sock.user?.lid || null;
  try {
    for (let i = 0; i < jids.length; i += 100) {
      const q = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol();
      jids.slice(i, i + 100).forEach((j) => q.withUser(new USyncUser().withId(j)));
      const r = await sock.executeUSyncQuery(q);
      if (!r?.list?.length) continue;
      for (const d of extractDeviceJids(r.list, me, meLid, false)) {
        if (!d?.user) continue;
        if (!byUser.has(d.user)) byUser.set(d.user, []);
        byUser.get(d.user).push(d);
      }
    }
  } catch { if (!byUser.size) return { ok: false, set: null }; }
  const cache = sock.__userDevicesCache;
  if (cache?.set) for (const [u, d] of byUser) { try { cache.set(u, d); } catch { /* */ } }
  if (!byUser.size) return { ok: false, set: null };
  const set = new Set(jids.filter((j) => byUser.has(j.split('@')[0].split(':')[0])));
  return { ok: true, set };
}

function watchAckErrors(sock, ids, ms = 7000) {
  const wanted = new Set(ids); const failed = new Map();
  return new Promise((resolve) => {
    const h = (ups) => {
      for (const u of Array.isArray(ups) ? ups : []) {
        if (wanted.has(u?.key?.id) && u?.update?.status === 0) failed.set(u.key.id, String(u.update.messageStubParameters?.[0] || 'erreur'));
      }
    };
    try { sock.ev.on('messages.update', h); } catch { return resolve(failed); }
    setTimeout(() => { try { sock.ev.off('messages.update', h); } catch { /* */ } resolve(failed); }, ms);
  });
}

/**
 * Publie sur TON statut. content = { text | image | video | audio… }.
 * @returns {{ok, count, parts:[{key, statusJidList}], mode, error?}}
 */
async function publishStatus(sock, content, jids, extras = {}) {
  const { generateWAMessageContent, generateWAMessageFromContent } = wa();
  const { backgroundColor, font, ...only } = content;
  const gen = await generateWAMessageContent(only, {
    upload: sock.waUploadToServer,
    ...(extras.backgroundColor || backgroundColor ? { backgroundColor: extras.backgroundColor || backgroundColor } : {}),
    ...(extras.font !== undefined ? { font: extras.font } : font !== undefined ? { font } : {}),
  });

  const { pns, lids } = await splitForms(sock, jids);
  const attempts = [];
  if (pns.length) attempts.push({ mode: 'numéros', list: pns, addressing: null });
  if (lids.length) attempts.push({ mode: 'lid', list: lids, addressing: 'lid' });
  if (!attempts.length) return { ok: false, count: 0, parts: [], error: 'aucun destinataire valide' };

  const SIZE = 500;
  const parts = []; let lastError = null; let mode = null; let count = 0; const diag = [];

  for (const att of attempts) {
    const sent = [];
    for (let i = 0; i < att.list.length; i += SIZE) {
      let list = att.list.slice(i, i + SIZE);
      const probe = await reachable(sock, list);
      if (probe.ok) list = list.filter((j) => probe.set.has(j));
      if (!list.length) { diag.push(`${att.mode}: aucun appareil joignable`); continue; }
      try {
        const full = generateWAMessageFromContent('status@broadcast', gen, { userJid: sock.user?.id });
        await sock.relayMessage('status@broadcast', full.message, {
          messageId: full.key.id,
          statusJidList: list,
          ...(att.addressing ? { additionalAttributes: { addressing_mode: att.addressing } } : {}),
        });
        sent.push({ id: full.key.id, list });
      } catch (e) { diag.push(`${att.mode}: relay ${e.message}`); }
    }
    if (!sent.length) continue;
    const failed = await watchAckErrors(sock, sent.map((s) => s.id));
    for (const s of sent) {
      if (failed.has(s.id)) { diag.push(`${att.mode}: rejeté par le serveur (code ${failed.get(s.id)})`); continue; }
      parts.push({ key: { remoteJid: 'status@broadcast', fromMe: true, id: s.id }, statusJidList: s.list });
      count += s.list.length; mode = att.mode;
    }
    if (parts.length) break; // forme acceptée : on ne double pas les publications
  }

  if (parts.length) return { ok: true, count, parts, mode };

  // Dernier recours : l'envoi natif de la bibliothèque (liste telle quelle).
  const nativeList = pns.length ? pns : jids;
  try {
    const sent = await sock.sendMessage('status@broadcast', content, { statusJidList: nativeList });
    if (sent?.key?.id) {
      const failed = await watchAckErrors(sock, [sent.key.id]);
      if (!failed.has(sent.key.id)) {
        return { ok: true, count: nativeList.length, mode: 'natif', diag: diag.join(' | '),
          parts: [{ key: { remoteJid: 'status@broadcast', fromMe: true, id: sent.key.id }, statusJidList: nativeList }] };
      }
      diag.push(`natif: rejeté par le serveur (code ${failed.get(sent.key.id)})`);
    }
  } catch (e) { diag.push(`natif: ${e.message}`); }
  console.warn('[STATUS] échec :', diag.join(' | '));
  return { ok: false, count: 0, parts: [], error: diag.join(' | ') || lastError || 'échec' };
}

/** Statut de groupe via relayMessage (sans sock.sendGroupStatus). */
async function sendGroupStatus(sock, groupJid, content, options = {}) {
  if (!String(groupJid || '').endsWith('@g.us')) throw new Error('jid @g.us requis');
  const lib = wa();
  if (typeof lib.generateWAMessage === 'function' && sock.relayMessage) {
    try {
      const full = await lib.generateWAMessage(groupJid, content, {
        userJid: sock.user?.id,
        upload: sock.waUploadToServer,
        ...(options.backgroundColor !== undefined ? { backgroundColor: options.backgroundColor } : {}),
        ...(options.font !== undefined ? { font: options.font } : {}),
      });
      if (!full?.message) throw new Error('contenu vide');
      const wrapped = {
        groupStatusMessageV2: { message: full.message },
        messageContextInfo: { ...full.message?.messageContextInfo, messageSecret: randomBytes(32) },
      };
      await sock.relayMessage(groupJid, wrapped, {
        messageId: full.key.id,
        additionalNodes: [{ tag: 'meta', attrs: { is_group_status: 'true', origin: 'group_status' } }],
      });
      return full;
    } catch (e) {
      if (typeof sock.sendGroupStatus !== 'function') throw e;
      console.warn('[groupStatus] voie relay échouée, repli sendGroupStatus :', e.message);
    }
  }
  if (typeof sock.sendGroupStatus === 'function') return sock.sendGroupStatus(groupJid, content, options);
  throw new Error('envoi de statut de groupe indisponible : mets à jour Baileys (>= 7.0.0-rc14) puis redémarre.');
}

module.exports = { buildAudience, publishStatus, sendGroupStatus, normalize };
