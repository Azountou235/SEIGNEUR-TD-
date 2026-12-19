'use strict';
/**
 * utils/voiceNote.js
 * ------------------
 * Prépare un audio pour un STATUT VOCAL natif de WhatsApp : la note vocale (avec sa forme d'onde et sa
 * durée, bouton lecture, micro sur la photo de profil) — pas une vidéo. C'est ce que publie un
 * téléphone quand on enregistre un statut vocal.
 *
 * Contenu à envoyer : { audio: Buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds, waveform }
 *
 * - Un audio déjà en Ogg/Opus est gardé tel quel ; tout autre format (mp3, m4a, wav, piste d'une vidéo…)
 *   est converti en Ogg/Opus mono 48 kHz, sans limite de durée (WhatsApp fixe la sienne).
 * - La forme d'onde (64 valeurs de 0 à 100) est calculée ici : sans elle, WhatsApp n'affiche qu'une
 *   barre plate.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { ensureFfmpeg, runFfmpeg } = require('./ffmpeg');

const WAVEFORM_SAMPLES = 64;

/** Durée en secondes (ffmpeg écrit « Duration: 00:00:39.12 » sur stderr). */
async function probeSeconds(file) {
  const bin = await ensureFfmpeg();
  return new Promise((resolve) => {
    execFile(bin, ['-hide_banner', '-i', file], (_error, _stdout, stderr) => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr || ''));
      resolve(m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0);
    });
  });
}

/** Forme d'onde : 64 valeurs 0-100 (moyenne des amplitudes par tranche, normalisée sur le maximum). */
async function waveformOf(file) {
  const bin = await ensureFfmpeg();
  const pcm = await new Promise((resolve, reject) => {
    execFile(
      bin,
      ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
      { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: 120000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
  const total = Math.floor(pcm.length / 2);
  if (total < WAVEFORM_SAMPLES) return undefined;
  const block = Math.floor(total / WAVEFORM_SAMPLES);
  const averages = [];
  for (let i = 0; i < WAVEFORM_SAMPLES; i += 1) {
    let sum = 0;
    for (let j = 0; j < block; j += 1) sum += Math.abs(pcm.readInt16LE((i * block + j) * 2));
    averages.push(sum / block);
  }
  const max = Math.max(...averages) || 1;
  return Uint8Array.from(averages.map((v) => Math.floor((100 * v) / max)));
}

/**
 * @param {Buffer} buffer audio d'origine
 * @param {{mimetype?: string}} [node] le message audio d'origine (pour reconnaître l'Ogg/Opus)
 * @returns {Promise<{ audio: Buffer, mimetype: string, ptt: true, seconds: number, waveform?: Uint8Array }>}
 */
async function prepare(buffer, node = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('audio vide');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toumai-vocal-'));
  const input = path.join(dir, 'entree.bin');
  const output = path.join(dir, 'vocal.ogg');
  try {
    fs.writeFileSync(input, buffer);
    const alreadyOpus = /ogg/i.test(String(node.mimetype || '')) && /opus/i.test(String(node.mimetype || ''));
    let finalFile = input;
    let finalBuffer = buffer;

    if (!alreadyOpus) {
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', input,
        '-map', '0:a:0', // seulement la 1re piste audio (une pochette Theora rendrait le son illisible côté WhatsApp)
        '-vn',
        '-ac', '1', '-ar', '48000',
        '-c:a', 'libopus', '-b:a', '32k',
        '-application', 'voip',
        '-f', 'ogg',
        output,
      ], { timeout: 180000 });
      finalBuffer = fs.readFileSync(output);
      finalFile = output;
      if (!finalBuffer.length) throw new Error('conversion du vocal vide');
    }

    const duration = await probeSeconds(finalFile);
    let waveform;
    try {
      waveform = await waveformOf(finalFile);
    } catch (_) {
      waveform = undefined; // sans forme d'onde le vocal reste lisible
    }
    return {
      audio: finalBuffer,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      seconds: Math.max(1, Math.round(duration || Number(node.seconds) || 1)),
      ...(waveform ? { waveform } : {}),
    };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* déjà nettoyé */ }
  }
}

module.exports = { prepare, waveformOf, probeSeconds };
