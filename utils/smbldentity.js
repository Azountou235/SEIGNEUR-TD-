'use strict';
/**
 * utils/smbIdentity.js
 * --------------------
 * Identité « téléphone WhatsApp Business » (SMB_ANDROID) pour qu'un compte WhatsApp
 * Business reçoive les vues uniques avec leur contenu (issue Baileys #2782).
 *
 * Contexte : un compte Business lié comme appareil « navigateur » (Windows/Firefox) reçoit
 * seulement des enveloppes vides pour les vues uniques. L'identité Android normale est
 * refusée pour Business (« You can only link to another WhatsApp Business app »).
 * D'après l'issue #2782, ça marche avec trois réglages posés ENSEMBLE :
 *   1. userAgent.platform = SMB_ANDROID (10)           → posé par ce patch
 *   2. webInfo présent dans le payload                  → natif, car browser[1] = 'Chrome'
 *   3. companion_platform_id = CHROME (code de liaison) → natif, browser[1] = 'Chrome'
 *   + DeviceProps.platformType = ANDROID_PHONE (16)     → posé par ce patch
 *
 * ⚠️ Le serveur WhatsApp décide au moment de la LIAISON : il faut relier le numéro
 * (voir BUSINESS_NUMBERS dans sessionManager.js). Aucun effet sur les autres numéros :
 * le patch ne touche que
 *   - les liaisons dont le tuple navigateur a `os = 'Android'` (SMB_BROWSER, jamais utilisé
 *     ailleurs : l'identité Android normale a os = '13'),
 *   - les connexions des numéros enregistrés avec markLogin().
 */
const fs = require('fs');
const path = require('path');
const { proto } = require('@whiskeysockets/baileys');
const logger = require('./logger');

// Mémoire des comptes Business reconnus (fichier caché : ignoré par la liste des sessions).
const KNOWN_FILE = path.join(__dirname, '..', 'sessions', '.business-numbers.json');

// « 23566123456:7@s.whatsapp.net » ou « +235 66 12 34 56 » → « 23566123456 » (sans suffixe d'appareil).
function numberOf(value) {
  return String(value || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

// os 'Android' (reconnu par le patch) + 'Chrome' (code de liaison accepté, webInfo présent).
const SMB_BROWSER = ['Android', 'Chrome', '14.0.0'];

const SMB_ANDROID = proto.ClientPayload?.UserAgent?.Platform?.SMB_ANDROID ?? 10;
const ANDROID_PHONE = proto.DeviceProps?.PlatformType?.ANDROID_PHONE ?? 16;

const loginNumbers = new Set(); // numéros (chiffres) à reconnecter en SMB_ANDROID
let patched = false;

/** Déclare qu'un numéro doit se reconnecter en identité Business. */
function markLogin(number) {
  const digits = numberOf(number);
  if (digits) loginNumbers.add(digits);
}

function readKnown() {
  try {
    const list = JSON.parse(fs.readFileSync(KNOWN_FILE, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch (_) {
    return [];
  }
}

/** Ce numéro a-t-il déjà été reconnu comme compte WhatsApp Business ? */
function isKnownBusiness(number) {
  const digits = numberOf(number);
  return !!digits && readKnown().includes(digits);
}

/** Mémorise un compte Business. Retourne true si c'est une nouveauté. */
function rememberBusiness(number) {
  const digits = numberOf(number);
  if (!digits) return false;
  const list = readKnown();
  if (list.includes(digits)) return false;
  list.push(digits);
  try {
    fs.mkdirSync(path.dirname(KNOWN_FILE), { recursive: true });
    fs.writeFileSync(KNOWN_FILE, JSON.stringify(list));
  } catch (error) {
    logger.warn(`[identité Business] mémorisation impossible : ${error.message}`);
  }
  return true;
}

function loginDigits(message) {
  const u = message?.username;
  if (u == null) return '';
  return String(typeof u.toString === 'function' ? u.toString() : u).replace(/\D/g, '');
}

// Payload de liaison dont le tuple navigateur est SMB_BROWSER (os = « Android »).
function isSmbRegistration(message) {
  if (!message?.devicePairingData?.deviceProps) return false;
  try {
    const props = proto.DeviceProps.decode(message.devicePairingData.deviceProps);
    return /^android/i.test(String(props?.os || ''));
  } catch (_) {
    return false;
  }
}

function shouldApply(message) {
  if (!message?.userAgent) return false;
  if (message.username != null) return loginNumbers.has(loginDigits(message)); // connexion
  if (message.devicePairingData) return isSmbRegistration(message);            // liaison
  return false;
}

/** Installe le patch (une seule fois par processus). */
function apply() {
  if (patched) return true;
  if (!proto?.ClientPayload?.fromObject || !proto?.ClientPayload?.encode || !proto?.DeviceProps?.encode) {
    logger.warn('[identité Business] protobuf introuvable : identité SMB_ANDROID impossible.');
    return false;
  }
  try {
    const originalFromObject = proto.ClientPayload.fromObject;
    proto.ClientPayload.fromObject = function fromObject(object, options) {
      const payload = originalFromObject.call(this, object, options);
      if (shouldApply(payload)) payload.userAgent.platform = SMB_ANDROID;
      return payload;
    };

    // socket.js encode le payload lui-même : second point d'entrée (idempotent).
    const originalClientEncode = proto.ClientPayload.encode;
    proto.ClientPayload.encode = function encode(message, writer) {
      if (shouldApply(message)) message.userAgent.platform = SMB_ANDROID;
      return originalClientEncode.call(this, message, writer);
    };

    // DeviceProps (payload de liaison uniquement) : ANDROID_PHONE seulement si os = « Android ».
    const originalPropsEncode = proto.DeviceProps.encode;
    proto.DeviceProps.encode = function encode(message, writer) {
      const next = message && typeof message === 'object' && String(message.os || '') === 'Android'
        ? { ...message, platformType: ANDROID_PHONE }
        : message;
      return originalPropsEncode.call(this, next, writer);
    };

    patched = true;
    logger.warn('[identité Business] identité SMB_ANDROID installée (ne s\'applique qu\'aux numéros Business déclarés).');
    return true;
  } catch (error) {
    logger.warn(`[identité Business] installation impossible : ${error.message}`);
    return false;
  }
}

module.exports = { SMB_BROWSER, SMB_ANDROID, apply, markLogin, isKnownBusiness, rememberBusiness, numberOf };
