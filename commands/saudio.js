/**
 * .saudio (alias .audiosticker, .sons, .sondsticker) — sticker **avec son**.
 *
 *   .saudio                       en réponse à une vidéo/gif → sticker animé
 *                                 + la piste son de la vidéo (5 s max)
 *   .saudio                       en réponse à une image + au-dessus un vocal
 *                                 → sticker statique + ce son (10 s max)
 *   .saudio                       en réponse à un vocal/audio seul → mémorise le
 *                                 son (5 min), puis on renvoie l'image avec
 *                                 `.saudio` pour l'associer
 *
 * WhatsApp : « sound stickers » (déploiement fin novembre 2026). Le sticker
 * porte une piste Ogg/Opus et l'application affiche un petit haut-parleur ;
 * le son dure 10 s maximum (5 s s'il vient d'une vidéo). Le destinataire doit
 * avoir une version de WhatsApp qui connaît les stickers sonores, sinon il voit
 * un sticker normal, sans son : ce n'est pas un bug du bot.
 */
'use strict';

const { makeSticker, packLabel } = require('../utils/toSticker');
const soundSticker = require('../utils/soundSticker');
const logger = require('../utils/logger');

// Son mémorisé en attendant l'image : une entrée par discussion, 5 minutes.
const audioCache = new Map(); // chatJid -> { buffer, at, seconds }
const CACHE_TTL_MS = 5 * 60 * 1000;

function cachedAudio(chatJid) {
  const entry = audioCache.get(chatJid);
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    audioCache.delete(chatJid);
    return null;
  }
  return entry;
}

function quoteOf(msg) {
  const info = msg.message?.extendedTextMessage?.contextInfo
    || msg.message?.imageMessage?.contextInfo
    || msg.message?.videoMessage?.contextInfo;
  return { info, quoted: info?.quotedMessage || null };
}

/** Télécharge un média cité (ou le média du message lui-même). */
async function grab(mediaNode) {
  return soundSticker.download({ message: mediaNode });
}

const HELP = '🎵 *Sticker avec son*\n\n'
  + '◦ `.saudio` en réponse à une *vidéo* ou un *gif* → sticker animé + le son de la vidéo\n'
  + '◦ `.saudio` en réponse à un *vocal* → je garde le son ; renvoie ensuite l’image (ou la vidéo) '
  + 'avec `.saudio` en réponse pour l’associer\n'
  + '◦ en réponse à une *image* avec un vocal cité juste au-dessus → les deux d’un coup\n\n'
  + '_Durées : 10 s pour un son, 5 s pour le son d’origine d’une vidéo. '
  + 'Le destinataire doit avoir un WhatsApp qui connaît les stickers sonores._';

module.exports = {
  name: 'saudio',
  aliases: ['audiosticker', 'sons', 'sondsticker'],
  execute: async (sock, msg) => {
    const chatJid = msg.key.remoteJid;
    const say = (text) => sock.sendMessage(chatJid, { text }, { quoted: msg });

    const { quoted } = quoteOf(msg);
    const own = msg.message || {};

    const visualNode = quoted?.videoMessage || quoted?.imageMessage || quoted?.stickerMessage
      || own.videoMessage || own.imageMessage
      || null;
    const quotedAudio = quoted?.audioMessage || null;
    const ownAudio = own.audioMessage || null;

    try {
      // 1. Pas d'image/vidéo : on mémorise le son et on explique la suite.
      if (!visualNode) {
        if (!quotedAudio && !ownAudio) {
          await say(HELP);
          return;
        }
        const buffer = await grab({ audioMessage: quotedAudio || ownAudio });
        audioCache.set(chatJid, { buffer, at: Date.now() });
        logger.info(`[saudio] son mémorisé pour ${chatJid} (${Math.round(buffer.length / 1024)} Ko)`);
        await say('🎧 *Son gardé en mémoire* (5 minutes).\n\n'
          + 'Envoie maintenant l’image ou la vidéo avec `.saudio` en réponse à ce message '
          + '(ou envoie-la directement avec la légende `.saudio`) : je collerai ce son dessus.');
        return;
      }

      await say('🎛️ Fabrication du sticker sonore…');

      // 2. Le visuel → WebP. Un sticker existant est déjà au bon format.
      let webp;
      if (quoted?.stickerMessage && !quoted.imageMessage && !quoted.videoMessage) {
        webp = await grab({ stickerMessage: quoted.stickerMessage });
      } else {
        const visualBuffer = await grab(
          quoted?.videoMessage ? { videoMessage: quoted.videoMessage }
            : quoted?.imageMessage ? { imageMessage: quoted.imageMessage }
              : own.videoMessage ? { videoMessage: own.videoMessage }
                : { imageMessage: own.imageMessage },
        );
        webp = await makeSticker(visualBuffer, packLabel());
      }

      // 3. Le son, par ordre de priorité :
      //    a. celui qui est cité (ou envoyé) dans le même message ;
      //    b. celui mis en mémoire juste avant ;
      //    c. la piste de la vidéo elle-même.
      let audio = null;
      let origin = null;
      if (quotedAudio || ownAudio) {
        audio = await soundSticker.toOggOpus(await grab({ audioMessage: quotedAudio || ownAudio }), { maxSeconds: 10 });
        origin = 'le son envoyé avec le message';
      } else if (cachedAudio(chatJid)) {
        audio = await soundSticker.toOggOpus(cachedAudio(chatJid).buffer, { maxSeconds: 10 });
        origin = 'le son mémorisé juste avant';
      } else if (quoted?.videoMessage || own.videoMessage) {
        const videoBuffer = await grab(quoted?.videoMessage ? { videoMessage: quoted.videoMessage } : { videoMessage: own.videoMessage });
        audio = await soundSticker.toOggOpus(videoBuffer, { maxSeconds: 5 });
        origin = 'la piste son de la vidéo';

        // 🎯 Synchronisation audio/animation : l'animation du sticker doit
        // couvrir EXACTEMENT la même fenêtre temporelle que le son (même
        // début = 0, même durée). Avant, l'animation était coupée à 6 s et
        // le son à 5 s : dès la première boucle du WebP, l'image et le son
        // se désynchronisaient. On régénère le WebP borné à la durée EXACTE
        // de l'audio (float, sans arrondi).
        try {
          webp = await makeSticker(videoBuffer, packLabel(), {
            maxSeconds: audio.duration || audio.seconds || 5,
          });
        } catch (syncError) {
          // re-encodage raté : on garde l'animation initiale (légère dérive)
          logger.warn(`[saudio] synchronisation animation/son impossible : ${syncError.message}`);
        }
      }

      if (!audio) {
        await say('🔇 Je n’ai pas trouvé de son.\n\n'
          + 'Réponds à une *vidéo* (je prends son audio), ou envoie d’abord le vocal avec `.saudio`, '
          + 'puis l’image avec `.saudio`.');
        return;
      }

      // 4. Métadonnées EXIF : WhatsApp exige l'empreinte du son.
      const sticker = await soundSticker.withSoundSha(webp, audio.sha256, packLabel());
      await soundSticker.sendSoundSticker(sock, chatJid, {
        webp: sticker,
        ogg: audio.buffer,
        seconds: audio.seconds,
        quoted: msg,
      });

      audioCache.delete(chatJid);
      await say(`✅ *Sticker sonore envoyé* — ${audio.seconds} s de son (${origin}).\n\n`
        + '_Si le destinataire n’entend rien, c’est sa version de WhatsApp : les stickers '
        + 'sonores arrivent progressivement, et l’aperçu reste muet jusqu’au toucher._');
    } catch (error) {
      logger.error(`[saudio] échec : ${error.message}`);
      await say(`❌ Sticker sonore impossible : ${error.message}\n\n`
        + '_Vérifie que ffmpeg est bien installé sur l’hébergeur , et que la vidéo '
        + 'ne dépasse pas quelques secondes._');
    }
  },
};
