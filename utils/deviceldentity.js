'use strict';
/**
 * utils/deviceIdentity.js
 * -----------------------
 * Quelle CLASSE D'APPAREIL le bot présente-t-il à WhatsApp ? (copie du comportement du bot qui
 * fonctionne : src/services/deviceIdentity.js + pairingPreflight.js + pairingCode.js)
 *
 * Problème (issue Baileys #2930, #2907, #2782, PR #2201) : depuis novembre 2026, WhatsApp ne
 * livre plus le contenu des vues uniques aux appareils liés de classe « navigateur ». Le seul
 * levier côté bot est la classe d'appareil présentée à WhatsApp :
 *
 *   1. 1re liaison (par CODE) : identité NAVIGATEUR (Windows/Firefox). Le code de liaison
 *      n'est accepté que pour un compagnon de classe navigateur.
 *   2. Dès que la session est ENREGISTRÉE (creds.registered, ou creds.account écrit au
 *      pair-success), les RECONNEXIONS passent automatiquement en identité ANDROID : c'est ce
 *      changement de classe qui fait livrer les vues uniques. Aucun ré-appairage manuel.
 *   3. Comptes WhatsApp BUSINESS (creds.platform préfixé « smb », issue #2782) : l'Android
 *      « brut » est refusé et le navigateur ne livre pas les vues uniques. Seul SMB_ANDROID (10)
 *      lie ET livre le contenu. Il faut TROIS réglages posés ensemble :
 *        (1) userAgent.platform = SMB_ANDROID (10)           → patch protobuf ci-dessous ;
 *        (2) ClientPayload.webInfo PRÉSENT                    → natif : SMB_BROWSER[1] = 'Chrome' ;
 *        (3) companion_platform_id = CHROME (code de liaison) → natif : SMB_BROWSER[1] = 'Chrome' ;
 *        + DeviceProps.platformType = ANDROID_PHONE (16)      → patch protobuf ci-dessous.
 *      Élection AUTOMATIQUE dès que creds.platform dit « smb » : rien à configurer.
 *
 * Réglage global : DEFAULT_IDENTITY ci-dessous (le panel n'accepte pas de variables
 * d'environnement). Un réglage PAR SESSION (settings.json, commande .socket) reste prioritaire.
 */

const fs = require('fs');
const path = require('path');
const baileys = require('@whiskeysockets/baileys');
const logger = require('./logger');
const sessionContext = require('./sessionContext');

// 🧬 Identité demandée par défaut : 'android' (comme le .env du bot de référence :
// DEVICE_IDENTITY=android), 'smb' ou 'web'. La variable d'environnement DEVICE_IDENTITY,
// si elle existe, est prioritaire.
const DEFAULT_IDENTITY = 'android';

const SESSIONS_DIR = path.join(__dirname, '..', 'sessions');

// Identité web : celle du socket de référence — Windows/Firefox.
const WEB_BROWSER = ['Windows', 'Firefox', '10.0.22631'];
// Identité téléphone : équivalent NETTOYÉ de Browsers.android('13') (qui donne ['13','Android','']
// donc os '13') : ici os 'Android', platformType ANDROID_PHONE (16), userAgent ANDROID (0).
const ANDROID_BROWSER = ['Android', 'Android', '14.0.0'];
// Identité téléphone BUSINESS (issue #2782) : os 'Android' mais browser[1] = 'Chrome' pour que la
// bibliothèque produise NATIVEMENT webInfo et companion_platform_id = CHROME.
const SMB_BROWSER = ['Android', 'Chrome', '14.0.0'];

let patched = false;
let patchKind = null; // null | 'android' | 'smb'
let originals = null; // fonctions d'origine, pour pouvoir DÉFAIRE le patch

/** Le protobuf de la bibliothèque réellement utilisée pour le socket. */
function protoOf() {
  return baileys.proto || null;
}

/** La bibliothèque sait-elle faire Browsers.android() (PR #2201) ? */
function nativeAndroid() {
  return typeof baileys.Browsers?.android === 'function';
}

/** Réglage PAR SESSION (settings.json), prioritaire sur l'environnement. */
function sessionIdentity(sessionId) {
  if (!sessionId) return null;
  try {
    const value = require('./settingsStore').getAllFor(sessionId)?.deviceIdentity;
    return value === 'android' || value === 'smb' || value === 'web' ? value : null;
  } catch (_) {
    return null;
  }
}

/** Les creds d'une session (null si absents ou illisibles). */
function readSessionCreds(sessionId) {
  if (!sessionId) return null;
  try {
    const file = path.join(SESSIONS_DIR, String(sessionId), 'auth', 'creds.json');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

/** La session a-t-elle déjà des creds (donc déjà liée) ? */
function hasCreds(sessionId) {
  return Boolean(readSessionCreds(sessionId)?.me?.id);
}

// ── Registre téléphone ────────────────────────────────────────────────────
// Le patch d'identité est GLOBAL au process (le protobuf est partagé entre toutes les sessions)
// mais les identités sont PAR SESSION. Pour qu'aucune session navigateur ne puisse hériter de
// l'identité Business/Android d'une autre, le patch ne touche que les payloads de CONNEXION dont
// le username figure dans ce registre (numéro → identité voulue). Les payloads d'ENREGISTREMENT
// (sans username) sont triés par le `os` du DeviceProps (« Android » vs « Windows »…).
const loginRegistry = new Map();
let registryScannedAt = 0;

/** Chiffres plausibles d'un sessionId (= numéro), sinon null. */
function digitsOf(sessionId) {
  const digits = String(sessionId || '').replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

/** Enregistre l'identité téléphone voulue pour CE numéro (appelé par mode()). */
function noteIdentity(sessionId, kind) {
  const digits = digitsOf(sessionId);
  if (digits && (kind === 'smb' || kind === 'android')) loginRegistry.set(digits, kind);
}

/** Balayage paresseux (10 s) : chaque session Business connue → 'smb'. */
function scanRegistry() {
  if (Date.now() - registryScannedAt < 10000) return;
  registryScannedAt = Date.now();
  try {
    for (const name of fs.readdirSync(SESSIONS_DIR)) {
      if (loginRegistry.has(name)) continue;
      if (!/^\d{8,15}$/.test(name)) continue;
      const creds = readSessionCreds(name);
      if (creds?.me?.id && /^smb/i.test(String(creds.platform || ''))) {
        loginRegistry.set(name, 'smb');
      }
    }
  } catch (_) {
    // dossier sessions absent (démarrage à froid) : le registre se remplira au fil des mode()
  }
}

/** Le payload de login porte-t-il un numéro ? (null sinon) */
function loginDigitsOf(object) {
  const raw = object?.username;
  if (raw == null) return null;
  const text = typeof raw === 'object' ? String(raw.toString?.() ?? '') : String(raw);
  const digits = text.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

/** Vide l'entrée du registre (la session repasse en navigateur). */
function forgetIdentity(sessionId) {
  const digits = digitsOf(sessionId);
  if (digits) loginRegistry.delete(digits);
}

/** Valeur demandée (`android`, `smb` ou `web`) : environnement, sinon DEFAULT_IDENTITY. */
function envMode() {
  const raw = String(process.env.DEVICE_IDENTITY ?? DEFAULT_IDENTITY).trim().toLowerCase();
  if (raw === 'android' || raw === 'phone') return 'android';
  if (raw === 'smb' || raw === 'smb_android' || raw === 'business') return 'smb';
  if (/^(1|true|yes|on)$/i.test(String(process.env.ANDROID_IDENTITY || '').trim())) return 'android';
  return 'web';
}

/**
 * L'identité à utiliser pour cette session : 'web', 'android' ou 'smb'.
 *
 * `pairingCode: true` impose 'web' (sauf compte Business) : le code de liaison n'existe que pour
 * les compagnons de classe NAVIGATEUR — en identité Android, WhatsApp refuse le code à la saisie.
 * Après la liaison, les reconnexions d'une session ENREGISTRÉE passent en Android.
 */
function mode(sessionId = null, { pairingCode = false } = {}) {
  const creds = readSessionCreds(sessionId);
  const registered = Boolean(creds?.me?.id) && Boolean(creds.registered || creds.account);
  // Business : `creds.platform` n'est écrit qu'au pair-success, avec `me` : un numéro lié dont la
  // plateforme dit « smb… » est un compte Business, même si `registered`/`account` manquent
  // (creds héritées d'une autre version de la bibliothèque).
  const business = Boolean(creds?.me?.id) && /^smb/i.test(String(creds.platform || ''));

  // 🏢 WhatsApp Business (issue #2782) : élection automatique dès que creds.platform dit « smb ».
  // Un réglage de session « web » explicite reste respecté (repli volontaire après un refus).
  if (business) {
    const perSession = sessionIdentity(sessionId);
    const decision = perSession === 'web' ? 'web'
      : perSession === 'smb' ? 'smb'
        : pairingCode ? 'smb' // trio #2782 dès la liaison ; repli web si refus
          : envMode() === 'web' ? 'web' : 'smb';
    if (decision === 'smb') noteIdentity(sessionId, 'smb');
    return decision;
  }

  // 🔑 Liaison par CODE : identité NAVIGATEUR imposée (WhatsApp refuse le code d'un compagnon téléphone).
  const perSession = sessionIdentity(sessionId);
  if (pairingCode) return 'web';
  // Réglage explicite « smb » d'une session pas encore identifiée Business : liaison directe en SMB_ANDROID.
  if (perSession === 'smb') return 'smb';
  if (perSession) return perSession;

  const wanted = envMode();
  if (wanted === 'web') return 'web';

  // 🔁 La reconnexion d'une session déjà ENREGISTRÉE passe en Android : c'est là que WhatsApp
  // livre les vues uniques.
  if (!creds?.me?.id) return 'web'; // jamais liée : 1re liaison en web
  if (!(creds.registered || creds.account)) return 'web'; // liaison pas finie
  noteIdentity(sessionId, 'android');
  return 'android';
}

/** Le tableau `browser` à passer à makeWASocket. */
function browser(sessionId = null, { pairingCode = false } = {}) {
  const active = mode(sessionId, { pairingCode });
  if (active === 'android') return [...ANDROID_BROWSER];
  if (active === 'smb') return [...SMB_BROWSER];
  return [...WEB_BROWSER];
}

/** Cible de patch : `smb` → SMB_ANDROID (issue #2782), sinon ANDROID. */
function applyProtoPatch(kind) {
  if (patched && patchKind === kind) return true;
  if (patched && patchKind !== kind) restoreProto();
  scanRegistry();

  const proto = protoOf();
  if (!proto?.ClientPayload?.fromObject) {
    logger.warn('[identité] protobuf introuvable : identité téléphone impossible, on reste en web.');
    return false;
  }

  try {
    const ANDROID = proto.ClientPayload.UserAgent?.Platform?.ANDROID ?? 0;
    const SMB_ANDROID = proto.ClientPayload.UserAgent?.Platform?.SMB_ANDROID ?? 10;
    const ANDROID_PHONE = proto.DeviceProps?.PlatformType?.ANDROID_PHONE ?? 16;

    // Tri identité : connexion → par numéro (registre) ; enregistrement → par `os` du DeviceProps
    // ('Android' = session téléphone, sinon on ne touche pas). Utilisé par fromObject ET encode.
    const phoneIdentityOf = (message, protoRef) => {
      if (!message?.userAgent) return null;
      if (message.username != null) {
        const digits = loginDigitsOf(message);
        return digits ? loginRegistry.get(digits) || null : null;
      }
      if (message.devicePairingData) {
        try {
          const props = protoRef.DeviceProps.decode(message.devicePairingData.deviceProps);
          return /^android/i.test(String(props?.os || '')) ? kind : null;
        } catch (_) {
          return null;
        }
      }
      return null;
    };

    const originalFromObject = proto.ClientPayload.fromObject;
    proto.ClientPayload.fromObject = function fromObject(object, options) {
      const payload = originalFromObject.call(this, object, options);
      const identity = phoneIdentityOf(payload, proto);
      if (identity === 'smb' && kind === 'smb') {
        // Issue #2782 : la VALEUR d'enum SMB_ANDROID (10) est ce que WhatsApp vérifie pour un compte Business.
        payload.userAgent.platform = SMB_ANDROID;
      } else if (identity === 'android' && kind === 'android') {
        payload.userAgent.platform = ANDROID;
        payload.userAgent.device = 'Android';
      }
      return payload;
    };

    // Second point d'entrée : socket.js encode le payload lui-même (réglage idempotent).
    const originalClientEncode = proto.ClientPayload.encode;
    proto.ClientPayload.encode = function encode(message, writer) {
      const identity = phoneIdentityOf(message, proto);
      if (identity === 'smb' && kind === 'smb') {
        message.userAgent.platform = SMB_ANDROID;
      } else if (identity === 'android' && kind === 'android') {
        message.userAgent.platform = ANDROID;
        message.userAgent.device = 'Android';
      }
      return originalClientEncode.call(this, message, writer);
    };

    // DeviceProps (payload d'enregistrement uniquement) : ANDROID_PHONE seulement si os = « Android ».
    const originalEncode = proto.DeviceProps.encode;
    proto.DeviceProps.encode = function encode(message, writer) {
      const next = message && typeof message === 'object' && String(message.os || '') === 'Android'
        ? { ...message, platformType: ANDROID_PHONE }
        : message;
      return originalEncode.call(this, next, writer);
    };

    originals = {
      fromObject: originalFromObject,
      clientEncode: originalClientEncode,
      encode: originalEncode,
      proto,
    };
    patched = true;
    patchKind = kind;
    logger.warn(`[identité] ⚙️ identité ${kind === 'smb' ? 'Business (SMB_ANDROID, issue #2782)' : 'Android'} appliquée (vues uniques).`);
    return true;
  } catch (error) {
    logger.warn(`[identité] application impossible : ${error.message}`);
    return false;
  }
}

/**
 * Applique l'identité téléphone au protobuf (idempotent), PAR SESSION : la décision se prend pour la
 * session qui va se connecter. À appeler AVANT la création du socket.
 * @returns {boolean} vrai si l'identité Android est active et appliquée
 */
function applyAndroidIdentity(sessionId = null, { pairingCode = false } = {}) {
  const wanted = mode(sessionId, { pairingCode });
  if (wanted === 'smb') {
    // getUserAgent() de la bibliothèque ne produit que ANDROID/WEB : SMB_ANDROID exige le patch protobuf.
    return applyProtoPatch('smb');
  }
  if (nativeAndroid()) {
    // La bibliothèque pose déjà platform ANDROID + ANDROID_PHONE depuis le tuple `browser` : aucun
    // patch ici. On défait un éventuel patch résiduel posé pour une session Business d'un autre numéro.
    if (patched) restoreProto();
    patched = false;
    return wanted === 'android';
  }
  if (wanted !== 'android') {
    // Une session web ne doit jamais hériter du patch.
    if (patched) restoreProto();
    return false;
  }
  return applyProtoPatch('android');
}

/** Défait le patch protobuf (retour en identité navigateur dans le même process). */
function restoreProto() {
  if (!originals?.proto) return false;
  try {
    originals.proto.ClientPayload.fromObject = originals.fromObject;
    if (originals.clientEncode) originals.proto.ClientPayload.encode = originals.clientEncode;
    originals.proto.DeviceProps.encode = originals.encode;
    originals = null;
    patched = false;
    patchKind = null;
    return true;
  } catch (error) {
    logger.warn(`[identité] retour arrière partiel : ${error.message}`);
    return false;
  }
}

/** Change l'identité d'UNE seule session (reconnexion nécessaire). */
function setForSession(sessionId, value) {
  const next = value === 'android' || value === 'smb' ? value : 'web';
  const settingsStore = require('./settingsStore');
  sessionContext.run(String(sessionId), () => settingsStore.set('deviceIdentity', next));
  if (next === 'web') forgetIdentity(sessionId);
  return next;
}

/** Retire le réglage propre à une session (elle reprend l'identité automatique). */
function clearForSession(sessionId) {
  const settingsStore = require('./settingsStore');
  sessionContext.run(String(sessionId), () => settingsStore.set('deviceIdentity', null));
  forgetIdentity(sessionId);
}

/**
 * Retour en identité NAVIGATEUR pour UNE session quand WhatsApp refuse une liaison en identité
 * téléphone : mieux vaut une session web qui marche qu'aucune session. Les autres numéros gardent
 * leur identité.
 */
function fallbackToWeb(sessionId) {
  try {
    setForSession(sessionId, 'web');
  } catch (error) {
    logger.warn(`[identité] repli par session impossible : ${error.message}`);
  }
  restoreProto();
  logger.warn(`[identité] ↩️ session ${sessionId} repliée en identité navigateur `
    + '(les vues uniques resteront retenues pour elle).');
}

/** Ce que voit l'appareil, pour .socket / diagnostic. */
function describe(sessionId = null) {
  const active = mode(sessionId);
  return {
    mode: active,
    browser: browser(sessionId).join(' / '),
    android: active === 'android',
    smb: active === 'smb',
    patched,
    native: nativeAndroid(),
    perSession: sessionIdentity(sessionId),
    business: /^smb/i.test(String(readSessionCreds(sessionId)?.platform || '')),
  };
}

/** Une ligne de diagnostic : pourquoi cette session a (ou n'a pas) l'identité téléphone. */
function diagnose(sessionId = null, { pairingCode = false } = {}) {
  const creds = readSessionCreds(sessionId);
  return [
    `module ok`,
    `réglage de session ${sessionIdentity(sessionId) || 'auto'}`,
    `défaut ${envMode()}`,
    `creds ${creds?.me?.id ? 'présentes' : 'absentes'}`,
    `registered=${Boolean(creds?.registered)}`,
    `account=${Boolean(creds?.account)}`,
    `plateforme=${creds?.platform || 'inconnue'}`,
    `décision=${mode(sessionId, { pairingCode })}`,
  ].join(' • ');
}

/** Remise à zéro (tests) : défait le patch, comme un démarrage à froid. */
function _reset() {
  restoreProto();
  patched = false;
  patchKind = null;
  originals = null;
  loginRegistry.clear();
  registryScannedAt = 0;
}

// ─────────────────────────────────────────────────────────────────────────
// Contrôle du payload de liaison (pairingPreflight)
// ─────────────────────────────────────────────────────────────────────────
// Avant de demander un code, on génère le VRAI payload d'enregistrement et on vérifie qu'il porte
// la bonne identité (plateforme, os, classe d'appareil). Un payload incohérent est ce que WhatsApp refuse.

const PLACEHOLDER_CREDS = () => ({
  registrationId: 123456,
  signedPreKey: {
    keyId: 1,
    keyPair: { public: Buffer.alloc(32, 1), private: Buffer.alloc(32, 2) },
    signature: Buffer.alloc(64, 3),
  },
  signedIdentityKey: { public: Buffer.alloc(32, 4), private: Buffer.alloc(32, 5) },
});

const FALLBACK_VERSION = [2, 3000, 1023223821];

function expectedPlatformType(browserName) {
  const name = String(browserName || '').toUpperCase();
  if (name === 'ANDROID') return 16; // ANDROID_PHONE
  const TABLE = { CHROME: 1, FIREFOX: 2, IE: 3, OPERA: 4, SAFARI: 5, EDGE: 6 };
  return TABLE[name] || 1;
}

/** Ce que le payload d'enregistrement DOIT contenir pour l'identité décidée. */
function expected(sessionId = null, { pairingCode = false } = {}) {
  const active = mode(sessionId, { pairingCode });
  const browserName = browser(sessionId, { pairingCode })[1];
  if (active === 'smb') {
    return { platform: 10, platformType: 16, platformName: 'SMB_ANDROID', os: /^android/i, label: 'téléphone (Business · SMB_ANDROID)' };
  }
  const android = active === 'android';
  return android
    ? { platform: 0, platformType: expectedPlatformType(browserName), platformName: 'ANDROID', os: /^android$/i, label: 'téléphone (Android)' }
    : { platform: 14, platformType: expectedPlatformType(browserName), platformName: 'WEB', os: /ubuntu|mac|windows|baileys/i, label: 'navigateur (web)' };
}

function inspectUnsafe({ version, browser: browserOverride, sessionId, pairingCode = false } = {}) {
  if (typeof baileys.generateRegistrationNode !== 'function') {
    throw new Error('generateRegistrationNode introuvable dans la bibliothèque');
  }
  const proto = protoOf();
  const wanted = expected(sessionId, { pairingCode });

  const payload = baileys.generateRegistrationNode(PLACEHOLDER_CREDS(), {
    version: Array.isArray(version) && version.length === 3 ? version : FALLBACK_VERSION,
    browser: browserOverride || browser(sessionId, { pairingCode }),
    syncFullHistory: false,
    countryCode: String(process.env.COUNTRY_CODE || 'US').toUpperCase(),
  });

  let deviceProps = null;
  try {
    deviceProps = proto.DeviceProps.decode(payload.devicePairingData?.deviceProps);
  } catch (_) {
    deviceProps = null;
  }

  const actual = {
    platform: payload.userAgent?.platform,
    platformName: Object.entries(proto.ClientPayload.UserAgent.Platform)
      .find(([, value]) => value === payload.userAgent?.platform)?.[0] || '?',
    os: deviceProps?.os || null,
    platformType: deviceProps?.platformType ?? null,
    pairingData: Boolean(payload.devicePairingData?.eRegid && payload.devicePairingData?.eKeytype),
  };

  const issues = [];
  if (actual.platform !== wanted.platform) {
    issues.push(`userAgent.platform = ${actual.platformName} (${actual.platform}) au lieu de ${wanted.platformName} (${wanted.platform})`);
  }
  if (actual.platformType !== wanted.platformType) {
    issues.push(`deviceProps.platformType = ${actual.platformType} au lieu de ${wanted.platformType}`);
  }
  if (wanted.os && actual.os && !wanted.os.test(actual.os)) {
    issues.push(`deviceProps.os = « ${actual.os} » incohérent avec l'identité ${wanted.label}`);
  }
  if (!actual.pairingData) {
    issues.push('devicePairingData incomplet (eRegid/eKeytype) : la liaison ne peut pas aboutir');
  }

  return {
    ok: issues.length === 0,
    identity: wanted.label,
    mode: mode(sessionId, { pairingCode }),
    actual,
    issues,
  };
}

/** Contrôle le payload ; en cas d'erreur du contrôle lui-même, la liaison reste autorisée. */
function inspect(options = {}) {
  try {
    return inspectUnsafe(options);
  } catch (error) {
    logger.warn(`[liaison] contrôle impossible (${error.message}) — liaison autorisée sans vérification.`);
    return {
      ok: true,
      skipped: true,
      error: error.message,
      identity: '?',
      mode: mode(options.sessionId, { pairingCode: options.pairingCode }),
      actual: {},
      issues: [],
    };
  }
}

/** Contrôle, et si incohérent re-pose le patch puis re-contrôle. */
function ensureConsistent(options = {}) {
  const { sessionId = null, pairingCode = false } = options;
  let report = inspect(options);
  if (report.ok) return report;

  const activeMode = mode(sessionId, { pairingCode });
  if (activeMode === 'android' || activeMode === 'smb') {
    _reset();
    applyAndroidIdentity(sessionId, { pairingCode });
  }
  report = inspect(options);
  if (!report.ok) {
    logger.error(`[liaison] ⚠️ payload incohérent : ${report.issues.join(' · ')}`);
  }
  return report;
}

function summarize(report) {
  if (report.skipped) return `contrôle indisponible (${report.error}) — liaison non vérifiée`;
  const a = report.actual;
  return `${report.identity} · UA ${a.platformName}(${a.platform}) · platformType ${a.platformType} · os ${a.os || '?'}`
    + `${report.ok ? '' : ` ⚠️ ${report.issues.join(' ; ')}`}`;
}

// ─────────────────────────────────────────────────────────────────────────
// Demande du code de liaison (pairingCode)
// ─────────────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeCode(raw) {
  const clean = String(raw || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
  if (clean.length !== 8) return null;
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

function socketIsOpen(sock) {
  const ws = sock?.ws;
  if (!ws) return true;
  if (typeof ws.isOpen === 'boolean') return ws.isOpen;
  if (typeof ws.readyState === 'number') return ws.readyState === 1;
  return true;
}

async function waitForSocket(sock, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (socketIsOpen(sock)) return true;
    await sleep(250);
  }
  logger.warn(`[liaison] socket toujours fermé après ${Math.round(timeoutMs / 1000)} s — demande tentée quand même.`);
  return socketIsOpen(sock);
}

/** Demande un code de liaison (3 tentatives) et le renvoie au format XXXX-XXXX. */
async function requestPairingCode(sock, phone, { attempts = 3 } = {}) {
  if (typeof sock?.requestPairingCode !== 'function') {
    throw new Error('cette version de la bibliothèque ne sait pas générer de code de liaison');
  }
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await waitForSocket(sock);
      const raw = await sock.requestPairingCode(phone);
      const code = normalizeCode(raw);
      if (!code) throw new Error(`code illisible reçu de WhatsApp : « ${String(raw).slice(0, 16)} »`);
      return code;
    } catch (error) {
      lastError = error;
      logger.warn(`[liaison] tentative ${attempt}/${attempts} : ${error.message}`);
      if (attempt < attempts) await sleep(1500 * attempt);
    }
  }
  throw lastError || new Error('demande de code impossible');
}

/** L'erreur ressemble-t-elle à un REFUS de WhatsApp (identité rejetée) ? */
function looksLikeRefusal(error) {
  const text = `${error?.message || ''} ${error?.output?.statusCode || ''}`;
  return /401|403|405|bad request|not.?authori|forbidden|connection failure|invalid|refus/i.test(text);
}

module.exports = {
  mode,
  browser,
  applyAndroidIdentity,
  fallbackToWeb,
  setForSession,
  clearForSession,
  sessionIdentity,
  hasCreds,
  envMode,
  restoreProto,
  describe,
  diagnose,
  _reset,
  inspect,
  ensureConsistent,
  summarize,
  requestPairingCode,
  looksLikeRefusal,
  normalizeCode,
  WEB_BROWSER,
  ANDROID_BROWSER,
  SMB_BROWSER,
  DEFAULT_IDENTITY,
};
