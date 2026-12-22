/**
 * utils/sessionManager.js
 *
 * Modèle multi-session : chaque numéro lié via le site (pairing) obtient
 * son propre dossier sous sessions/<numéro>/ et devient un bot
 * indépendant et persistant.
 *
 * CORRECTIFS PAR RAPPORT À L'ANCIENNE VERSION
 * -------------------------------------------
 * 1. Pairing rejoué à chaque reconnexion : `opts.phoneNumber` restait dans
 *    la closure de reconnexion. Après 1 connexion réussie, la moindre
 *    coupure relançait requestPairingCode() sur un compte DÉJÀ lié, ce qui
 *    fait déconnecter/bannir la session par WhatsApp. Maintenant le
 *    pairing n'est demandé que si les creds ne sont pas encore liées, et
 *    les callbacks du pairing sont abandonnés après la 1re ouverture.
 * 2. Sessions détruites à tort : connectionReplaced / badSession
 *    supprimaient le dossier (creds incluses). Maintenant seule une vraie
 *    déconnexion (loggedOut) retire la session, et même là les fichiers
 *    sont ARCHIVÉS (sessions/.removed/) au lieu d'être effacés.
 * 3. Relance au démarrage sans filet : si startSession() échouait au boot
 *    (réseau, fs...), la session n'était JAMAIS retentée jusqu'au prochain
 *    redémarrage. Un superviseur (toutes les 60s) relance désormais toute
 *    session liée qui est absente ou bloquée (connexion/reconnexion qui ne
 *    revient pas), avec backoff.
 * 4. creds.json corrompu (process tué en pleine écriture) : Baileys
 *    repartait silencieusement de creds vides → la session attendait un QR
 *    que personne ne scanne, sans jamais répondre. Maintenant : écriture
 *    des creds sérialisée + copie de secours creds.json.bak validée, et
 *    restauration automatique au démarrage.
 * 5. Arrêt propre (SIGTERM/SIGINT) : on attend la fin des écritures de
 *    creds avant de quitter, pour ne pas laisser de fichier tronqué lors
 *    d'un redémarrage de l'hébergeur.
 * 6. Hébergeur à disque éphemère (Heroku, Render...) : si DATABASE_URL est
 *    défini, les fichiers d'auth sont miroirés dans PostgreSQL et
 *    restaurés au démarrage. Sans DATABASE_URL, rien ne change (disque).
 * 7. Backoff persistant, version WhatsApp mise en cache (plus de dépendance
 *    réseau bloquante à chaque reconnexion), autobio moins agressif
 *    (1 min -> 10 min, un changement de statut chaque minute est un
 *    comportement très suspect pour WhatsApp).
 */

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const NodeCache = require('node-cache');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  Browsers,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const logger = require('./logger');
const { groupCache } = require('./groupCache');
const sessionContext = require('./sessionContext');
const {
  registerConnectionHandler,
  cancelReconnect,
  forgetSession,
  isReconnectPending,
} = require('../events/connection');
const { registerMessageHandler } = require('../events/messages');
const { scheduleAutoJoin } = require('./autoJoin');
// 👥 Audience réelle des statuts (utils/statusAudience.js) : écoute les contacts et le réglage de
// confidentialité du statut. Absent du panel → le bot démarre quand même (les commandes de statut le diront).
let statusAudience;
try {
  statusAudience = require('./statusAudience');
} catch (error) {
  logger.warn(`[sessionManager] utils/statusAudience.js non chargé (${String(error.message).split('\n')[0].slice(0, 100)}) : audience des statuts désactivée.`);
  statusAudience = { attach: () => {} };
}

// 🩺 Pont des statuts « visibles par tous » (utils/streamHealth.js) : sans lui, la bibliothèque refuse ces
// statuts sans les lire (ni vue automatique, ni .statusreact). Absent du panel → le bot démarre quand même.
let streamHealth;
try {
  streamHealth = require('./streamHealth');
} catch (error) {
  logger.warn(`[sessionManager] utils/streamHealth.js non chargé (${String(error.message).split('\n')[0].slice(0, 100)}) : pont des statuts désactivé.`);
  streamHealth = { install: () => {}, libraryVersion: () => '?' };
}
let libraryLogged = false;

// 🧬 Classe d'appareil présentée à WhatsApp (utils/deviceIdentity.js) : navigateur, Android, ou
// téléphone Business (SMB_ANDROID). Si ce fichier est absent du panel, le bot démarre quand même
// (identité navigateur) au lieu de planter : un avertissement est affiché.
// Le nom exact est « deviceIdentity.js » (I majuscule). Comme le i majuscule et le L minuscule se
// confondent à l'écran, les écritures « deviceidentity.js » et « deviceldentity.js » sont acceptées.
let deviceIdentity = null;
let identityError = null;
for (const name of ['./deviceIdentity', './deviceidentity', './deviceldentity']) {
  try {
    deviceIdentity = require(name);
    identityError = null;
    break;
  } catch (error) {
    // MODULE_NOT_FOUND sur CE nom = fichier absent ; toute autre erreur = fichier présent mais cassé.
    const absent = error.code === 'MODULE_NOT_FOUND' && String(error.message).split('\n')[0].includes(name.slice(2));
    if (!absent) { identityError = error; break; }
    if (!identityError) identityError = error;
  }
}
if (!deviceIdentity) {
  const absent = identityError?.code === 'MODULE_NOT_FOUND' && /deviceI?[il]dentity/i.test(String(identityError.message).split('\n')[0]);
  const raison = absent ? 'fichier ABSENT du dossier utils (nom attendu : deviceIdentity.js, avec un i majuscule)' : `fichier présent mais illisible : ${String(identityError?.message).split('\n')[0].slice(0, 120)}`;
  logger.warn(`[sessionManager] utils/deviceIdentity.js non chargé (${raison}) : identité Android/Business désactivée.`);
  deviceIdentity = {
    mode: () => 'web',
    envMode: () => 'web',
    browser: () => ['Windows', 'Firefox', '10.0.22631'],
    applyAndroidIdentity: () => false,
    fallbackToWeb: () => {},
    setForSession: () => {},
    ensureConsistent: () => ({ ok: true, skipped: true, error: 'module absent', identity: '?', issues: [], actual: {} }),
    summarize: () => 'contrôle indisponible — liaison non vérifiée',
    requestPairingCode: async (sock, phone) => {
      const code = await sock.requestPairingCode(phone);
      return code.match(/.{1,4}/g)?.join('-') || code;
    },
    looksLikeRefusal: () => false,
    sessionIdentity: () => null,
    diagnose: () => `module deviceIdentity NON CHARGÉ — ${raison}`,
  };
}

const SESSIONS_DIR = path.join(__dirname, '..', 'sessions');
const REMOVED_DIR_NAME = '.removed';
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const USE_DB = !!process.env.DATABASE_URL;
const db = USE_DB ? require('./db') : null;

// sessionId -> { sock, intervals: number[], startedAt }
const activeSessions = new Map();

// Sessions pour lesquelles un code de pairing a déjà été demandé (persiste
// entre les reconnexions automatiques pour ne JAMAIS en redemander un).
const pairingCodeSent = new Set();

// Sessions pour lesquelles on a déjà retenté une liaison en identité navigateur après un refus.
const pairingFallbackDone = new Set();
// Délai de secours avant de demander le code si le serveur n'a pas poussé l'événement `qr`.
const PAIRING_CODE_FALLBACK_MS = 12 * 1000;

// Sessions en cours de (re)démarrage — évite que le superviseur et le
// handler de reconnexion démarrent deux sockets en même temps.
const starting = new Set();

// Sessions mises en pause : sessionId -> timestamp avant lequel on n'y touche pas.
const suspended = new Map();

// Sessions arrêtées MANUELLEMENT via .stop — le superviseur ne doit jamais
// les relancer tout seul tant qu'un .open n'a pas été fait.
const manuallyPaused = new Set();

// Échecs de démarrage consécutifs par session (pour le backoff du superviseur).
const failCounts = new Map();

// Dernière Map de commandes connue (utilisée par le superviseur).
let lastCommands = null;

const SUPERVISOR_INTERVAL_MS = 60 * 1000;
const STALL_MS = 5 * 60 * 1000; // connexion/reconnexion bloquée au-delà => relance forcée
const SUSPEND_MS = 10 * 60 * 1000;
const DB_SYNC_INTERVAL_MS = 30 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─────────────────────────────────────────────────────────────────────────
// Chemins & lecture des creds
// ─────────────────────────────────────────────────────────────────────────

function authDir(sessionId) {
  return path.join(SESSIONS_DIR, sessionId, 'auth');
}

function bindSessionContext(sock, sessionId) {
  const originalOn = sock.ev.on.bind(sock.ev);
  sock.ev.on = (event, listener) =>
    originalOn(event, (...args) => sessionContext.run(sessionId, () => listener(...args)));
  return sock;
}

function isIgnoredDirName(name) {
  return name.startsWith('.') || name.startsWith('qr-temp-');
}

function readJsonFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Lit les creds (fichier principal, sinon copie de secours). */
function readCreds(dir) {
  return readJsonFile(path.join(dir, 'creds.json')) || readJsonFile(path.join(dir, 'creds.json.bak'));
}

const warnedCorrupt = new Set();

/**
 * Une session "connue" = déjà liée (creds.me présent). Les dossiers de
 * pairing inachevés ne sont plus relancés au boot (ils attendaient un QR
 * que personne ne scannait, sans jamais répondre).
 */
function listKnownSessions() {
  if (!fs.existsSync(SESSIONS_DIR)) return [];
  return fs.readdirSync(SESSIONS_DIR).filter((name) => {
    if (isIgnoredDirName(name)) return false;
    try {
      const dir = authDir(name);
      if (!fs.existsSync(path.join(dir, 'creds.json')) && !fs.existsSync(path.join(dir, 'creds.json.bak'))) {
        return false;
      }
      const creds = readCreds(dir);
      if (!creds) {
        if (!warnedCorrupt.has(name)) {
          warnedCorrupt.add(name);
          logger.error(`[${name}] creds.json illisible et aucune sauvegarde valide — re-pairing nécessaire.`);
        }
        return false;
      }
      return !!creds.me?.id;
    } catch {
      return false;
    }
  });
}

/**
 * Restaure creds.json depuis creds.json.bak si le principal est corrompu.
 * Retourne false si la session est irrécupérable (elle est alors archivée).
 */
function repairCreds(sessionId, dir) {
  const main = path.join(dir, 'creds.json');
  const bak = path.join(dir, 'creds.json.bak');

  const mainOk = !!readJsonFile(main);
  if (mainOk) return true;

  if (readJsonFile(bak)) {
    fs.copyFileSync(bak, main);
    logger.warn(`[${sessionId}] creds.json corrompu/absent — restauré depuis creds.json.bak.`);
    return true;
  }

  if (fs.existsSync(main)) {
    logger.error(`[${sessionId}] creds.json corrompu et aucune sauvegarde valide — session archivée, re-pairing nécessaire.`);
    archiveSession(sessionId);
    return false;
  }

  return true; // pas de creds du tout : nouvelle session (pairing / QR)
}

// ─────────────────────────────────────────────────────────────────────────
// Écriture sûre des creds (sérialisée + copie de secours)
// ─────────────────────────────────────────────────────────────────────────

const saveChains = new Map(); // sessionId -> dernière promesse d'écriture

function backupCreds(dir) {
  try {
    const main = path.join(dir, 'creds.json');
    const raw = fs.readFileSync(main, 'utf8');
    JSON.parse(raw); // on ne sauvegarde jamais un fichier invalide
    const tmp = path.join(dir, 'creds.json.bak.tmp');
    fs.writeFileSync(tmp, raw);
    fs.renameSync(tmp, path.join(dir, 'creds.json.bak'));
  } catch (error) {
    logger.warn(`[creds] Sauvegarde de secours impossible: ${error.message}`);
  }
}

function makeSafeSaveCreds(sessionId, dir, saveCreds) {
  return () => {
    const previous = saveChains.get(sessionId) || Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        await saveCreds();
        backupCreds(dir);
        scheduleDbSync(sessionId);
      })
      .catch((error) => {
        logger.error(`[${sessionId}] [creds] Échec de sauvegarde: ${error.message}`);
      });
    saveChains.set(sessionId, next);
    return next;
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Miroir PostgreSQL optionnel (hébergeurs à disque éphémère)
// ─────────────────────────────────────────────────────────────────────────

const dbSynced = new Map(); // `${sessionId}/${fichier}` -> mtimeMs déjà envoyé
let authTableReady = null;
let dbSyncRunning = false;
const dbSyncTimers = new Map();

function ensureAuthTable() {
  if (!authTableReady) {
    authTableReady = db
      .query(
        `CREATE TABLE IF NOT EXISTS wa_auth_files (
           session_id TEXT NOT NULL,
           file_name  TEXT NOT NULL,
           data       TEXT NOT NULL,
           updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           PRIMARY KEY (session_id, file_name)
         )`
      )
      .catch((error) => {
        authTableReady = null;
        throw error;
      });
  }
  return authTableReady;
}

async function syncSessionToDb(sessionId) {
  if (!USE_DB) return;
  const dir = authDir(sessionId);
  if (!fs.existsSync(dir)) return;

  await ensureAuthTable();

  const present = new Set();
  for (const file of fs.readdirSync(dir)) {
    if (file.endsWith('.tmp') || file.endsWith('.bak')) continue;

    const full = path.join(dir, file);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    present.add(file);
    const key = `${sessionId}/${file}`;
    if (dbSynced.get(key) === stat.mtimeMs) continue;

    let data;
    try {
      data = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    // On ne copie jamais des creds corrompues vers la base.
    if (file === 'creds.json') {
      try {
        JSON.parse(data);
      } catch {
        continue;
      }
    }

    await db.query(
      `INSERT INTO wa_auth_files (session_id, file_name, data)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id, file_name)
       DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [sessionId, file, data]
    );
    dbSynced.set(key, stat.mtimeMs);
  }

  // Fichiers supprimés localement (Baileys consomme des pre-keys...).
  const prefix = `${sessionId}/`;
  for (const key of [...dbSynced.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const file = key.slice(prefix.length);
    if (present.has(file)) continue;
    await db.query('DELETE FROM wa_auth_files WHERE session_id = $1 AND file_name = $2', [sessionId, file]);
    dbSynced.delete(key);
  }
}

function scheduleDbSync(sessionId, delayMs = 3000) {
  if (!USE_DB) return;
  if (dbSyncTimers.has(sessionId)) return;
  const t = setTimeout(() => {
    dbSyncTimers.delete(sessionId);
    syncSessionToDb(sessionId).catch((error) =>
      logger.warn(`[${sessionId}] [db-sync] ${error.message}`)
    );
  }, delayMs);
  dbSyncTimers.set(sessionId, t);
}

async function syncAllToDb() {
  if (!USE_DB || dbSyncRunning) return;
  dbSyncRunning = true;
  try {
    for (const sessionId of listKnownSessions()) {
      try {
        await syncSessionToDb(sessionId);
      } catch (error) {
        logger.warn(`[${sessionId}] [db-sync] ${error.message}`);
      }
    }
  } finally {
    dbSyncRunning = false;
  }
}

async function deleteSessionFromDb(sessionId) {
  if (!USE_DB) return;
  const prefix = `${sessionId}/`;
  for (const key of [...dbSynced.keys()]) if (key.startsWith(prefix)) dbSynced.delete(key);
  try {
    await ensureAuthTable();
    await db.query('DELETE FROM wa_auth_files WHERE session_id = $1', [sessionId]);
  } catch (error) {
    logger.warn(`[${sessionId}] [db-sync] Suppression en base impossible: ${error.message}`);
  }
}

/** Au boot : recrée sur disque les sessions présentes en base mais absentes localement. */
async function restoreSessionsFromDb() {
  if (!USE_DB) return;
  try {
    await ensureAuthTable();
    const { rows: ids } = await db.query('SELECT DISTINCT session_id FROM wa_auth_files');

    for (const { session_id: sessionId } of ids) {
      if (isIgnoredDirName(sessionId)) continue;
      const dir = authDir(sessionId);
      if (fs.existsSync(path.join(dir, 'creds.json'))) continue; // le disque local fait foi

      const { rows } = await db.query(
        'SELECT file_name, data FROM wa_auth_files WHERE session_id = $1',
        [sessionId]
      );
      if (!rows.some((r) => r.file_name === 'creds.json')) continue;

      fs.mkdirSync(dir, { recursive: true });
      for (const row of rows) {
        // Protection contre un nom de fichier malveillant (../).
        if (path.basename(row.file_name) !== row.file_name) continue;
        const full = path.join(dir, row.file_name);
        fs.writeFileSync(full, row.data);
        dbSynced.set(`${sessionId}/${row.file_name}`, fs.statSync(full).mtimeMs);
      }
      logger.info(`[${sessionId}] Session restaurée depuis PostgreSQL (${rows.length} fichier(s)).`);
    }
  } catch (error) {
    logger.error(`[sessionManager] Restauration depuis PostgreSQL impossible: ${error.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Arrêt / archivage
// ─────────────────────────────────────────────────────────────────────────

function stopSession(sessionId) {
  cancelReconnect(sessionId);
  const entry = activeSessions.get(sessionId);
  if (!entry) return;
  entry.intervals.forEach(clearInterval);
  try {
    entry.sock.ev.removeAllListeners();
    entry.sock.end(new Error('stopped'));
  } catch (_) {
    // Le socket est peut-être déjà mort — sans importance.
  }
  activeSessions.delete(sessionId);
}

/**
 * Retire une session (logout réel). Les fichiers sont déplacés dans
 * sessions/.removed/ au lieu d'être supprimés : rien n'est perdu
 * définitivement par erreur.
 */
function archiveSession(sessionId) {
  stopSession(sessionId);
  forgetSession(sessionId);
  pairingCodeSent.delete(sessionId);
  suspended.delete(sessionId);
  failCounts.delete(sessionId);

  const src = path.join(SESSIONS_DIR, sessionId);
  try {
    if (fs.existsSync(src)) {
      const destRoot = path.join(SESSIONS_DIR, REMOVED_DIR_NAME);
      fs.mkdirSync(destRoot, { recursive: true });
      fs.renameSync(src, path.join(destRoot, `${sessionId}-${Date.now()}`));
    }
  } catch (error) {
    logger.warn(`[${sessionId}] Archivage impossible (${error.message}) — suppression.`);
    fs.rm(src, { recursive: true, force: true }, () => {});
  }

  deleteSessionFromDb(sessionId);
}

// Conservé pour compatibilité avec l'ancien code.
function removeSession(sessionId) {
  archiveSession(sessionId);
}

/** Appelé par connection.js quand une session ne doit plus être relancée automatiquement. */
function handleFatal(sessionId, reason) {
  if (reason === 'loggedOut') {
    logger.error(`[${sessionId}] Session arrêtée définitivement (loggedOut) — archivée.`);
    archiveSession(sessionId);
    return;
  }
  // connectionReplaced / badSession : on conserve les fichiers et on retente plus tard.
  logger.error(`[${sessionId}] Session suspendue ${SUSPEND_MS / 60000} min (${reason}) — fichiers conservés.`);
  stopSession(sessionId);
  suspended.set(sessionId, Date.now() + SUSPEND_MS);
}

// ─────────────────────────────────────────────────────────────────────────
// Version WhatsApp en cache
// ─────────────────────────────────────────────────────────────────────────

let cachedVersion = null;
let cachedVersionAt = 0;

// Lit la révision actuelle de WhatsApp Web directement sur web.whatsapp.com.
// (la liste de versions embarquée dans la bibliothèque est souvent périmée,
// et WhatsApp répond alors 405 "Connection closed".)
async function fetchWebVersion() {
  const res = await fetch('https://web.whatsapp.com/sw.js', {
    headers: {
      'sec-fetch-site': 'same-origin',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const match = text.match(/\\?"client_revision\\?":\s*(\d+)/);
  if (!match) throw new Error('client_revision introuvable');
  return [2, 3000, +match[1]];
}

async function getWaVersion() {
  if (cachedVersion && Date.now() - cachedVersionAt < 60 * 60 * 1000) return cachedVersion;

  // 1) Version forcée à la main : WA_VERSION=2,3000,1023223821
  const forced = (process.env.WA_VERSION || '').split(',').map((n) => parseInt(n, 10));
  if (forced.length === 3 && forced.every((n) => Number.isFinite(n))) {
    cachedVersion = forced;
    cachedVersionAt = Date.now();
    logger.info(`[sessionManager] Version WhatsApp forcée : ${forced.join('.')}`);
    return cachedVersion;
  }

  // 2) Version lue sur web.whatsapp.com
  try {
    cachedVersion = await fetchWebVersion();
    cachedVersionAt = Date.now();
    logger.info(`[sessionManager] Version WhatsApp Web : ${cachedVersion.join('.')}`);
    return cachedVersion;
  } catch (error) {
    logger.warn(`[sessionManager] Lecture de la version sur web.whatsapp.com impossible (${error.message}).`);
  }

  // 3) Repli : fonction de la bibliothèque
  try {
    const result = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10000)),
    ]);
    if (result?.version) {
      cachedVersion = result.version;
      cachedVersionAt = Date.now();
      logger.info(`[sessionManager] Version WhatsApp (bibliothèque) : ${cachedVersion.join('.')}`);
      return cachedVersion;
    }
  } catch (error) {
    logger.warn(`[sessionManager] fetchLatestBaileysVersion indisponible (${error.message}) — version par défaut de la bibliothèque.`);
  }
  return cachedVersion || undefined;
}

// ─────────────────────────────────────────────────────────────────────────
// Démarrage d'une session
// ─────────────────────────────────────────────────────────────────────────

/**
 * Démarre (ou redémarre) le bot pour une session donnée.
 *
 * @param {string} sessionId - le numéro WhatsApp (sans +), sert d'ID unique
 * @param {Map}    commands  - la Map de commandes déjà chargée
 * @param {object} [opts]
 * @param {string} [opts.phoneNumber]   - premier pairing uniquement
 * @param {(code: string) => void} [opts.onPairingCode]
 * @param {(sock) => void} [opts.onOpen]
 */
async function startSession(sessionId, commands, opts = {}) {
  if (commands) lastCommands = commands;
  starting.add(sessionId);
  try {
    const sock = await startSessionInternal(sessionId, commands, opts);
    if (sock) failCounts.delete(sessionId);
    return sock;
  } finally {
    starting.delete(sessionId);
  }
}

// 🏢 Compte Business : le numéro est marqué « en ligne » en permanence (réglage du bot de référence).
// Effet connu : WhatsApp coupe alors les notifications du téléphone (il ne sonne plus). Mets `false`
// si le téléphone du compte Business doit sonner ; teste ensuite que les vues uniques Business arrivent
// toujours (c'est le réglage avec lequel elles ont été livrées).
const BUSINESS_MARK_ONLINE = true;

async function startSessionInternal(sessionId, commands, opts = {}) {
  const { phoneNumber, onPairingCode, onOpen } = opts;

  // Ferme proprement l'ancien socket de CETTE session uniquement.
  stopSession(sessionId);

  const dir = authDir(sessionId);
  fs.mkdirSync(dir, { recursive: true });

  // Restaure les creds depuis la copie de secours si besoin (sinon Baileys
  // repartirait silencieusement de creds vides).
  if (!repairCreds(sessionId, dir)) return null;

  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const safeSaveCreds = makeSafeSaveCreds(sessionId, dir, saveCreds);

  const wasAlreadyRegistered = state.creds.registered;
  // Déjà lié => on ne redemande JAMAIS de code de pairing, même si
  // opts.phoneNumber est encore présent dans la closure de reconnexion.
  const alreadyPaired = !!(wasAlreadyRegistered || state.creds.me?.id);
  const pairingPhone = alreadyPaired ? undefined : phoneNumber;

  const version = await getWaVersion();
  // 🧬 Classe d'appareil — flux du bot de référence (voir utils/deviceIdentity.js) :
  //   • 1re liaison par CODE : identité navigateur (Windows/Firefox) — WhatsApp refuse le code
  //     d'un compagnon téléphone ;
  //   • reconnexions d'une session ENREGISTRÉE : identité Android → les vues uniques suivent ;
  //   • compte WhatsApp BUSINESS (creds.platform = « smb… ») : identité SMB_ANDROID (issue #2782),
  //     élue automatiquement. Le réglage doit être posé AVANT la création du socket : la
  //     bibliothèque construit son ClientPayload au moment de se connecter.
  const pairingByCode = Boolean(pairingPhone);
  if (pairingByCode && deviceIdentity.envMode() !== 'web'
    && deviceIdentity.mode(sessionId, { pairingCode: true }) === 'web') {
    logger.warn(`[${sessionId}] 🔑 liaison par CODE → identité Web imposée (WhatsApp refuse le code d'un compagnon Android). `
      + 'Une fois le code validé, les reconnexions passeront automatiquement en Android (ou Business).');
  }
  deviceIdentity.applyAndroidIdentity(sessionId, { pairingCode: pairingByCode });
  const decidedIdentity = deviceIdentity.mode(sessionId, { pairingCode: pairingByCode });
  const browser = deviceIdentity.browser(sessionId, { pairingCode: pairingByCode });
  logger.info(`[${sessionId}] Identité de l'appareil : ${browser.join(' / ')} · identité ${decidedIdentity}`);
  logger.info(`[${sessionId}] Identité — ${deviceIdentity.diagnose(sessionId, { pairingCode: pairingByCode })}`);
  logger.info(`[${sessionId}] Liaison : registered=${!!state.creds.registered} • account=${!!state.creds.account} • me=${!!state.creds.me?.id} • plateforme=${state.creds.platform || 'inconnue'}`);
  // 🎚️ Réglages du socket selon l'identité, chacun GARDANT la configuration qui a fonctionné :
  //   • compte Business (smb) : réglages du bot de référence (markOnlineOnConnect: true, délais 60 s /
  //     keep-alive 10 s) — ce sont ceux avec lesquels les vues uniques Business sont livrées ;
  //   • numéros standard (android / web) : réglages d'origine de ce bot (markOnlineOnConnect: false,
  //     délais 90 s / keep-alive 15 s) — ceux avec lesquels les vues uniques standard étaient livrées.
  const socketProfile = decidedIdentity === 'smb'
    ? { name: 'Business', markOnline: BUSINESS_MARK_ONLINE, queryTimeoutMs: 60000, connectTimeoutMs: 60000, keepAliveMs: 10000 }
    : { name: 'standard', markOnline: false, queryTimeoutMs: 90000, connectTimeoutMs: 90000, keepAliveMs: 15000 };
  const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    // Clés de chiffrement mises en cache : déchiffrement plus fiable et plus rapide.
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' })),
    },
    logger: baileysLogger,
    printQRInTerminal: false,
    generateHighQualityLinkPreview: false,
    // Permet à WhatsApp de redemander un message (retry) : on le relit dans le cache du bot.
    getMessage: async (key) => {
      try {
        return sessionContext.run(sessionId, () => {
          const c = require('./messageCache').get(key.remoteJid, key.id);
          if (!c) return undefined;
          if (c.rawMessage) return c.rawMessage;
          return c.text ? { conversation: c.text } : undefined;
        });
      } catch (_) {
        return undefined;
      }
    },
    // ⏱️ Réglages du socket PAR IDENTITÉ (voir socketProfile plus haut).
    defaultQueryTimeoutMs: socketProfile.queryTimeoutMs,
    connectTimeoutMs: socketProfile.connectTimeoutMs,
    keepAliveIntervalMs: socketProfile.keepAliveMs,
    retryRequestDelayMs: 1000,
    syncFullHistory: false,
    markOnlineOnConnect: socketProfile.markOnline,
    browser,
    cachedGroupMetadata: async (jid) => groupCache.get(jid),
    msgRetryCounterCache: new NodeCache({ stdTTL: 10 * 60, useClones: false }),
  });

  // La version RÉELLEMENT installée sur le panel (la plage ^7.0.0-rc.9 du package.json suit les nouvelles
  // versions à chaque réinstallation) : indispensable pour comprendre un changement de comportement.
  if (!libraryLogged) {
    libraryLogged = true;
    logger.info(`[sessionManager] bibliothèque WhatsApp installée : @whiskeysockets/baileys ${streamHealth.libraryVersion()}`);
  }
  try {
    streamHealth.install(sock);
  } catch (error) {
    logger.warn(`[${sessionId}] pont des statuts non installé : ${error.message}`);
  }

  bindSessionContext(sock, sessionId);
  try {
    statusAudience.attach(sock, sessionId);
  } catch (error) {
    logger.warn(`[${sessionId}] audience des statuts non attachée : ${error.message}`);
  }

  const intervals = [];
  activeSessions.set(sessionId, { sock, intervals, startedAt: Date.now() });

  sock.__state = 'connecting';
  // Informations de session lues par utils/viewOnceRecover.js pour expliquer précisément un échec.
  sock.__sessionId = sessionId;
  sock.__creds = state.creds; // creds vivantes : platform = smbi/smba pour un compte WhatsApp Business
  sock.__identity = decidedIdentity;
  sock.__identityDiag = `${deviceIdentity.diagnose(sessionId, { pairingCode: pairingByCode })} • socket ${socketProfile.name} (en ligne=${socketProfile.markOnline})`;
  sock.__socketProfile = socketProfile;
  // .etat : chats privés qui ont écrit au bot depuis CETTE connexion.
  // Remis à zéro à chaque reconnexion (voir events/messages.js pour le remplissage).
  sock.__newChats = new Set();
  sock.__stateSince = Date.now();

  sock.ev.on('creds.update', safeSaveCreds);

  // Suivi d'état utilisé par le superviseur.
  sock.ev.on('connection.update', ({ connection }) => {
    if (connection) {
      sock.__state = connection;
      sock.__stateSince = Date.now();
    }
  });

  // Rejet automatique des appels si .anticall est actif pour cette session.
  sock.ev.on('call', async (calls) => {
    const settingsStore = require('./settingsStore');
    if (!settingsStore.get('anticall', false)) return;

    for (const call of calls) {
      if (call.status !== 'offer' && call.status !== 'ringing') continue;
      try {
        await sock.rejectCall(call.id, call.from);
        logger.info(`[${sessionId}] [anticall] Rejected incoming call from ${call.from}`);
      } catch (error) {
        logger.error(`[${sessionId}] [anticall] Failed to reject call: ${error.message}`);
        continue;
      }
      try {
        const message = settingsStore.get(
          'anticallMessage',
          "🚫 Anticall activé, je ne peux pas recevoir d'appels pour le moment !"
        );
        await sock.sendMessage(call.from, { text: message });
      } catch (error) {
        logger.error(`[${sessionId}] [anticall] Failed to send message: ${error.message}`);
      }
    }
  });

  sock.ev.on('connection.update', async ({ connection, qr }) => {
    if (qr && !phoneNumber) {
      opts.onQr?.(qr);
    }

    // ── Demande du code de liaison ────────────────────────────────────────
    // Le code n'est VALIDE que si le serveur a terminé le handshake : une demande partie sur
    // « connecting » part en concurrence avec lui, le serveur ne l'enregistre jamais (le code
    // s'affiche mais WhatsApp le déclare invalide). Le signal sûr est l'événement `qr` : le
    // serveur ne le pousse qu'APRÈS un handshake réussi. On demande donc le code À CE MOMENT.
    const requestCode = async () => {
      if (!pairingPhone || pairingCodeSent.has(sessionId)) return;
      pairingCodeSent.add(sessionId);
      try {
        // 1️⃣ Le payload qui part contient-il vraiment la bonne identité ?
        const preflight = deviceIdentity.ensureConsistent({ version, sessionId, pairingCode: pairingByCode });
        logger.info(`[${sessionId}] [pairing] ${deviceIdentity.summarize(preflight)}`);
        if (!preflight.ok) {
          throw new Error(`identité de liaison incohérente — ${preflight.issues.join(' ; ')}`);
        }

        // 2️⃣ Le code, sur un serveur PRÊT (3 tentatives max).
        const formatted = await deviceIdentity.requestPairingCode(sock, pairingPhone);
        logger.info(`[${sessionId}] 👑 Code de pairing : ${formatted} (${preflight.identity})`);
        onPairingCode?.(formatted);
      } catch (error) {
        logger.error(`[${sessionId}] [pairing] ${error.message}`);
        pairingCodeSent.delete(sessionId);

        // 3️⃣ Refus de WhatsApp en identité téléphone (Android ou Business) : on refait la liaison
        // en identité navigateur (une seule fois), PAR SESSION, plutôt que de laisser sans code.
        const refusedMode = deviceIdentity.mode(sessionId);
        if ((refusedMode === 'android' || refusedMode === 'smb')
          && !pairingFallbackDone.has(sessionId)
          && deviceIdentity.looksLikeRefusal(error)) {
          pairingFallbackDone.add(sessionId);
          deviceIdentity.fallbackToWeb(sessionId);
          logger.warn(`[${sessionId}] [pairing] liaison refusée en identité ${refusedMode === 'smb' ? 'Business (SMB_ANDROID)' : 'Android'} — `
            + 'nouvelle tentative en identité navigateur (les vues uniques resteront retenues).');
          sock.__pairingFallback = true; // la fermeture qui suit n'est pas un échec
          try { stopSession(sessionId); } catch (_) { /* socket déjà arrêté */ }
          setTimeout(() => {
            startSession(sessionId, commands, opts).catch((retryError) => {
              logger.error(`[${sessionId}] [pairing] reprise en navigateur impossible : ${retryError.message}`);
            });
          }, 2000);
        }
      }
    };

    if (qr && pairingPhone) {
      await requestCode();
    } else if (connection === 'connecting' && pairingPhone) {
      // Filet : le serveur pousse normalement un `qr` en 1-3 s ; sinon on tente après un délai.
      setTimeout(() => { requestCode().catch(() => {}); }, PAIRING_CODE_FALLBACK_MS);
    }

    if (connection === 'open') {
      pairingCodeSent.delete(sessionId);
      // 🧬 Mémorise l'identité réellement utilisée : la session se reconnectera avec la même classe d'appareil.
      try {
        if (sock.__identity === 'android') deviceIdentity.setForSession(sessionId, 'android');
      } catch (error) {
        logger.debug?.(`[${sessionId}] identité non mémorisée : ${error.message}`);
      }
      try {
        await Promise.resolve(onOpen?.(sock));
      } catch (error) {
        logger.error(`[${sessionId}] [onOpen] ${error.message}`);
      }
      // Les callbacks de pairing ne servent qu'à la 1re ouverture : on les
      // abandonne pour que les reconnexions suivantes ne les rejouent pas.
      opts = {};
      scheduleAutoJoin(sock);
      scheduleDbSync(sessionId, 1000);
    }
  });

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'close' && !wasAlreadyRegistered && !sock.__toumaiOpened) {
      // 515 (restartRequired) est le redémarrage NORMAL juste après un
      // pairing réussi : ce n'est pas un échec, on ne l'annonce pas au site.
      const closeCode = lastDisconnect?.error?.output?.statusCode;
      if (closeCode !== 515 && !sock.__pairingFallback) opts.onClose?.(lastDisconnect);
    }
    if (connection === 'open') {
      sock.__toumaiOpened = true;
      // Horodatage propre à CE socket (voir commands/up.js).
      sock.__connectedAt = Date.now();
    }
  });

  // Groupes : cache + welcome/goodbye/antietranger.
  sock.ev.on('groups.update', async ([event]) => {
    try {
      if (!event?.id) return;
      const metadata = await sock.groupMetadata(event.id);
      groupCache.set(event.id, metadata);
    } catch (error) {
      logger.error(`[${sessionId}] [groupCache] ${error.message}`);
    }
  });

  sock.ev.on('group-participants.update', async (event) => {
    try {
      if (!event?.id) return;
      const metadata = await sock.groupMetadata(event.id);
      groupCache.set(event.id, metadata);

      const settingsStore = require('./settingsStore');
      const groupSettingsStore = require('./groupSettingsStore');

      // .antipromote — annule une promotion admin faite par quelqu'un qui
      // n'est ni owner ni admin (ex. un compte compromis, un bug WhatsApp,
      // ou un admin qui en promeut un autre sans l'accord du owner).
      if (event.action === 'promote' && groupSettingsStore.get(event.id, 'antipromote', false)) {
        const config = require('../config/config');
        // Avec antipromote actif, seul le owner du bot peut promouvoir —
        // toute autre promotion (même faite par un admin du groupe) est
        // automatiquement annulée.
        const authorJid = event.author;
        const authorNumber = authorJid ? authorJid.split('@')[0].split(':')[0] : null;
        const ownerNumber = settingsStore.get('ownerNumber', config.ownerNumber);
        const authorIsAllowed = authorJid && authorNumber === ownerNumber;
        if (!authorIsAllowed) {
          for (const participant of event.participants) {
            try {
              await sock.groupParticipantsUpdate(event.id, [participant], 'demote');
            } catch (e) {
              logger.error(`[${sessionId}] [antipromote] Échec de la rétrogradation de ${participant}: ${e.message}`);
            }
          }
          await sock.sendMessage(event.id, { text: '🚫 *Antipromote* : promotion annulée (non autorisée).' }).catch(() => {});
        }
      }

      if (event.action === 'add' && groupSettingsStore.get(event.id, 'antietranger', false)) {
        const allowedCodes = groupSettingsStore.get(event.id, 'antietrangerCodes', ['235']);
        for (const entry of event.participants) {
          const participant = entry.phoneNumber || entry.id || entry;
          const number = String(participant).split('@')[0];
          const matches = allowedCodes.some((code) => number.startsWith(code));
          if (!matches) {
            try {
              await sock.groupParticipantsUpdate(event.id, [participant], 'remove');
              await sock.sendMessage(event.id, {
                text: `🌍🚫 @${number} removed — this group only allows numbers from: ${allowedCodes.join(', ')}`,
                mentions: [participant],
              });
            } catch (e) {
              logger.error(`[${sessionId}] [antietranger] Failed to remove ${number}: ${e.message}`);
            }
          }
        }
      }

      if (settingsStore.get('welcomegoodbye', false)) {
        for (const entry of event.participants) {
          const participant = entry.phoneNumber || entry.id || entry;
          const perGroup = groupSettingsStore.getAll(event.id);

          if (event.action === 'add' && perGroup.welcome) {
            await sock.sendMessage(event.id, {
              text: `👋 Welcome @${participant.split('@')[0]} to *${metadata.subject}*! Glad to have you here.`,
              mentions: [participant],
            });
          } else if (event.action === 'remove' && perGroup.goodbye) {
            await sock.sendMessage(event.id, {
              text: `👋 @${participant.split('@')[0]} has left *${metadata.subject}*. Goodbye!`,
              mentions: [participant],
            });
          }
        }
      }
    } catch (error) {
      logger.error(`[${sessionId}] [groupCache] ${error.message}`);
    }
  });

  // Autobio : toutes les 10 min (avant : 1 min — changer le statut du
  // profil chaque minute est un signal d'abus très net pour WhatsApp).
  const autobioIntervalId = setInterval(async () => {
    try {
      if (sock.__state !== 'open') return;
      const settingsStore = require('./settingsStore');
      if (!settingsStore.get('autobio', false)) return;

      const config = require('../config/config');
      const quotes = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', 'config', 'autobioQuotes.json'), 'utf8')
      );
      const quoteIndex = Math.floor(Date.now() / (12 * 60 * 60 * 1000)) % quotes.length;
      const quote = quotes[quoteIndex];

      const now = new Date();
      const timeStr = new Intl.DateTimeFormat('en-GB', {
        timeZone: config.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      }).format(now);
      const dateStr = new Intl.DateTimeFormat('en-GB', {
        timeZone: config.timezone, day: '2-digit', month: '2-digit', year: 'numeric',
      }).format(now);

      await sock.updateProfileStatus(`TOUMAÏ-MD is alive now\n${dateStr} ${timeStr}\n"${quote}"`);
    } catch (error) {
      logger.error(`[${sessionId}] [autobio] ${error.message}`);
    }
  }, 10 * 60 * 1000);
  intervals.push(autobioIntervalId);

  const wapresenceIntervalId = setInterval(async () => {
    try {
      if (sock.__state !== 'open') return;
      const settingsStore = require('./settingsStore');
      if (settingsStore.get('wapresence', false)) await sock.sendPresenceUpdate('available');
    } catch (error) {
      logger.error(`[${sessionId}] [wapresence] ${error.message}`);
    }
  }, 30 * 1000);
  intervals.push(wapresenceIntervalId);

  // Reconnexion / erreurs fatales. onFatal ne fait JAMAIS de process.exit()
  // (ça couperait tous les autres numéros) et ne supprime plus les creds
  // sauf en cas de vrai loggedOut.
  registerConnectionHandler(
    sock,
    () => startSession(sessionId, commands, opts),
    wasAlreadyRegistered,
    sessionId,
    (reason) => handleFatal(sessionId, reason)
  );

  registerMessageHandler(sock, commands);

  return sock;
}

// ─────────────────────────────────────────────────────────────────────────
// Superviseur : filet de sécurité contre les sessions mortes
// ─────────────────────────────────────────────────────────────────────────

function noteStartFailure(sessionId) {
  const fails = (failCounts.get(sessionId) || 0) + 1;
  failCounts.set(sessionId, fails);
  const waitMs = Math.min(30000 * 2 ** (fails - 1), 30 * 60 * 1000);
  suspended.set(sessionId, Date.now() + waitMs);
  logger.warn(`[${sessionId}] Échec de démarrage n°${fails} — prochaine tentative dans ${Math.round(waitMs / 1000)}s.`);
}

async function superviseSessions() {
  if (!lastCommands) return;
  const now = Date.now();

  for (const sessionId of listKnownSessions()) {
    if (starting.has(sessionId)) continue;
    if (manuallyPaused.has(sessionId)) continue;

    const until = suspended.get(sessionId);
    if (until && now < until) continue;

    const entry = activeSessions.get(sessionId);

    let reason = null;
    if (!entry) {
      reason = 'session absente (arrêtée ou échec de démarrage)';
    } else if (!isReconnectPending(sessionId)) {
      const sock = entry.sock;
      const state = sock.__state;
      const since = sock.__stateSince || entry.startedAt;
      if (state !== 'open' && now - since > STALL_MS) {
        reason = `bloquée en "${state}" depuis ${Math.round((now - since) / 1000)}s`;
      } else if (state === 'open' && sock.ws?.isOpen === false && now - since > 60 * 1000) {
        reason = 'socket fermé alors que la session se croit connectée';
      }
    }

    if (!reason) continue;

    suspended.delete(sessionId);
    logger.warn(`[${sessionId}] [superviseur] ${reason} → relance.`);
    try {
      await startSession(sessionId, lastCommands);
    } catch (error) {
      logger.error(`[${sessionId}] [superviseur] Échec de relance: ${error.message}`);
      noteStartFailure(sessionId);
    }
    await sleep(2000 + Math.random() * 2000); // étale les relances
  }
}

let backgroundStarted = false;
function startBackgroundTasks() {
  if (backgroundStarted) return;
  backgroundStarted = true;

  setInterval(() => {
    superviseSessions().catch((error) => logger.error(`[superviseur] ${error.message}`));
  }, SUPERVISOR_INTERVAL_MS);

  if (USE_DB) {
    setInterval(() => {
      syncAllToDb().catch((error) => logger.warn(`[db-sync] ${error.message}`));
    }, DB_SYNC_INTERVAL_MS);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Arrêt propre du process (redémarrage de l'hébergeur)
// ─────────────────────────────────────────────────────────────────────────

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.warn(`[sessionManager] ${signal} reçu — sauvegarde des sessions avant arrêt...`);

  const hardStop = setTimeout(() => process.exit(0), 8000);
  try {
    await Promise.allSettled([...saveChains.values()]);
    if (USE_DB) {
      await Promise.race([syncAllToDb(), sleep(5000)]);
    }
  } catch (_) {
    // on quitte quoi qu'il arrive
  }
  clearTimeout(hardStop);
  process.exit(0);
}

if (!global.__sessionShutdownHooks) {
  global.__sessionShutdownHooks = true;
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// ─────────────────────────────────────────────────────────────────────────
// Démarrage de toutes les sessions
// ─────────────────────────────────────────────────────────────────────────

/**
 * À appeler une fois au démarrage du process : relance automatiquement
 * tous les numéros déjà liés (disque, ou PostgreSQL si DATABASE_URL).
 */
async function loadAllSessions(commands) {
  lastCommands = commands;

  await restoreSessionsFromDb();

  const ids = listKnownSessions();
  if (ids.length === 0) {
    logger.info('[sessionManager] Aucune session existante à relancer.');
  } else {
    logger.info(`[sessionManager] Relance de ${ids.length} session(s) existante(s): ${ids.join(', ')}`);
  }

  for (let i = 0; i < ids.length; i += 1) {
    const sessionId = ids[i];
    try {
      await startSession(sessionId, commands);
    } catch (error) {
      // Plus d'abandon définitif : le superviseur retentera avec backoff.
      logger.error(`[sessionManager] Échec relance de ${sessionId}: ${error.message}`);
      noteStartFailure(sessionId);
    }
    // Étale les connexions pour ne pas ressembler à une rafale suspecte.
    if (i < ids.length - 1) {
      await sleep(4000 + Math.random() * 3000);
    }
  }

  startBackgroundTasks();
}

/**
 * Utilisé uniquement par le flux QR : la session démarre sous un ID
 * temporaire puis est "rebaptisée" avec le vrai numéro.
 */
async function claimSessionId(tempId, newId, commands) {
  stopSession(tempId); // ferme le socket temporaire SANS supprimer ses fichiers
  forgetSession(tempId);
  stopSession(newId); // si ce numéro tournait déjà, on coupe avant d'écraser ses fichiers

  const oldDir = path.join(SESSIONS_DIR, tempId);
  const newDir = path.join(SESSIONS_DIR, newId);
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  if (fs.existsSync(newDir)) fs.rmSync(newDir, { recursive: true, force: true });
  fs.renameSync(oldDir, newDir);

  const sock = await startSession(newId, commands);
  scheduleDbSync(newId, 2000);
  return sock;
}

/**
 * .stop <numéro> — coupe une session SANS supprimer ses fichiers, et
 * empêche le superviseur de la relancer tout seul tant que .open n'a pas
 * été fait. Utilisable depuis n'importe quelle session par un super admin.
 */
function pauseSession(sessionId) {
  manuallyPaused.add(sessionId);
  suspended.delete(sessionId);
  failCounts.delete(sessionId);
  stopSession(sessionId);
}

/**
 * .open <numéro> — lève la pause manuelle et relance la session.
 * Retourne false si la session n'a jamais été configurée (aucun fichier).
 */
async function resumeSession(sessionId, commands) {
  manuallyPaused.delete(sessionId);
  if (!listKnownSessions().includes(sessionId)) return false;
  await startSession(sessionId, commands || lastCommands);
  return true;
}

function isSessionPaused(sessionId) {
  return manuallyPaused.has(sessionId);
}

module.exports = {
  SESSIONS_DIR,
  authDir,
  activeSessions,
  listKnownSessions,
  startSession,
  stopSession,
  removeSession,
  loadAllSessions,
  claimSessionId,
  pauseSession,
  resumeSession,
  isSessionPaused,
};
