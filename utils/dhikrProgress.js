'use strict';
/**
 * utils/dhikrProgress.js
 * ----------------------
 * Remplace la réaction ⏳ pendant un téléchargement :
 *   1) le bot envoie une invocation en arabe (au hasard) en réponse au lien,
 *   2) puis il compte : 1, 2, 3 (un message chacun),
 *   3) puis « Prêt 🎊🎉 »,
 *   4) et juste après, la commande envoie le média.
 * Le décompte se fait PENDANT le téléchargement : il ne rallonge pas l'attente.
 * Si le téléchargement dure plus longtemps, « Prêt » n'est envoyé qu'une fois le média prêt.
 */

// Invocations possibles (une au hasard à chaque téléchargement)
const PHRASES = [
  'أستغفر الله',               // Astaghfirullah
  'سبحان الله',                // Subhanallah
  'لا إله إلا الله',           // La ilaha illallah
  'الحمد لله',                 // Alhamdulillah
  'الله أكبر',                 // Allahou akbar
  'سبحان الله وبحمده',         // Subhanallahi wa bihamdihi
  'لا حول ولا قوة إلا بالله',  // La hawla wa la quwwata illa billah
];

const STEP_DELAY_MS = 1200; // pause entre deux messages du décompte

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Démarre le décompte. À appeler AVANT de lancer le téléchargement.
 *   const progress = startProgress(sock, chatJid, msg);
 *   ... téléchargement ...
 *   await progress.ready();   // succès : envoie « Prêt 🎊🎉 » (après le décompte)
 *   await progress.fail();    // échec  : attend la fin du décompte, n'envoie rien d'autre
 */
function startProgress(sock, chatJid, quotedMsg) {
  const phrase = PHRASES[Math.floor(Math.random() * PHRASES.length)];

  const countdown = (async () => {
    await sock.sendMessage(chatJid, { text: phrase }, { quoted: quotedMsg });
    for (const n of ['1', '2', '3']) {
      await sleep(STEP_DELAY_MS);
      await sock.sendMessage(chatJid, { text: n });
    }
  })().catch(() => { /* un message raté ne doit jamais bloquer le téléchargement */ });

  return {
    async ready() {
      await countdown;
      await sock.sendMessage(chatJid, { text: 'Prêt 🎊🎉' }).catch(() => {});
    },
    async fail() {
      await countdown;
    },
  };
}

module.exports = { startProgress, PHRASES };
