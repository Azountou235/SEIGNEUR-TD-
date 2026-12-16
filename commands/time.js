// .time <ville|pays> — l'heure locale partout dans le monde.
//
//   .time Tchad            → 🕐 Il est 14:23 à « Tchad »
//   .time Paris            → 🕐 Il est 15:23 à « Paris »
//
// Résolution du fuseau : table locale intégrée (villes et pays les plus demandés, y compris
// l'Afrique centrale — fonctionne même sans réseau) puis, à défaut, le géocodage Open-Meteo
// (gratuit, sans clé) qui renvoie le fuseau IANA de n'importe quelle ville ou pays.
// L'heure est calculée LOCALEMENT avec Intl.DateTimeFormat : aucune API de temps.
const axios = require('axios');
const logger = require('../utils/logger');

/** Normalise une entrée : minuscules, sans accents, séparateurs → espaces. */
function norm(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// 🗺️ Table locale : entrée normalisée → fuseau IANA.
const TZ_TABLE = {
  // Haïti et Caraïbes
  haiti: 'America/Port-au-Prince', 'port au prince': 'America/Port-au-Prince',
  'port au prince haiti': 'America/Port-au-Prince', delmas: 'America/Port-au-Prince',
  carrefour: 'America/Port-au-Prince', petionville: 'America/Port-au-Prince',
  'petion ville': 'America/Port-au-Prince', jacmel: 'America/Port-au-Prince',
  'cap haitien': 'America/Port-au-Prince', 'les cayes': 'America/Port-au-Prince',
  gonaives: 'America/Port-au-Prince', jeremie: 'America/Port-au-Prince',
  hinche: 'America/Port-au-Prince', 'gros morne': 'America/Port-au-Prince',
  jamaique: 'America/Jamaica', jamaica: 'America/Jamaica', kingston: 'America/Jamaica',
  'republique dominicaine': 'America/Santo_Domingo', 'santo domingo': 'America/Santo_Domingo',
  cuba: 'America/Havana', havane: 'America/Havana', havana: 'America/Havana',
  guadeloupe: 'America/Guadeloupe', 'pointe a pitre': 'America/Guadeloupe',
  martinique: 'America/Martinique', 'fort de france': 'America/Martinique',
  guyane: 'America/Cayenne', cayenne: 'America/Cayenne',
  // Amériques
  'new york': 'America/New_York', nyc: 'America/New_York', 'new york city': 'America/New_York',
  'etats unis': 'America/New_York', usa: 'America/New_York', 'united states': 'America/New_York',
  miami: 'America/New_York', boston: 'America/New_York', washington: 'America/New_York',
  orlando: 'America/New_York', atlanta: 'America/New_York', houston: 'America/Chicago',
  chicago: 'America/Chicago', dallas: 'America/Chicago',
  'los angeles': 'America/Los_Angeles', californie: 'America/Los_Angeles',
  'san francisco': 'America/Los_Angeles', seattle: 'America/Los_Angeles',
  toronto: 'America/Toronto', montreal: 'America/Toronto', canada: 'America/Toronto',
  ottawa: 'America/Toronto', quebec: 'America/Toronto',
  'mexique': 'America/Mexico_City', 'mexico city': 'America/Mexico_City',
  panama: 'America/Panama', 'costa rica': 'America/Costa_Rica',
  colombia: 'America/Bogota', bogota: 'America/Bogota', colombie: 'America/Bogota',
  perou: 'America/Lima', lima: 'America/Lima', peru: 'America/Lima',
  chili: 'America/Santiago', santiago: 'America/Santiago',
  argentine: 'America/Argentina/Buenos_Aires', 'buenos aires': 'America/Argentina/Buenos_Aires',
  bresil: 'America/Sao_Paulo', brazil: 'America/Sao_Paulo', 'sao paulo': 'America/Sao_Paulo',
  'rio de janeiro': 'America/Sao_Paulo', rio: 'America/Sao_Paulo', brasilia: 'America/Sao_Paulo',
  // Europe
  paris: 'Europe/Paris', france: 'Europe/Paris',
  londres: 'Europe/London', london: 'Europe/London', uk: 'Europe/London',
  'royaume uni': 'Europe/London', angleterre: 'Europe/London', 'grande bretagne': 'Europe/London',
  edimbourg: 'Europe/London', ecosse: 'Europe/London', dublin: 'Europe/Dublin', irlande: 'Europe/Dublin',
  bruxelles: 'Europe/Brussels', belgique: 'Europe/Brussels',
  suisse: 'Europe/Zurich', geneve: 'Europe/Zurich', zurich: 'Europe/Zurich',
  berlin: 'Europe/Berlin', allemagne: 'Europe/Berlin', munich: 'Europe/Berlin',
  madrid: 'Europe/Madrid', espagne: 'Europe/Madrid', barcelone: 'Europe/Madrid',
  rome: 'Europe/Rome', italie: 'Europe/Rome', milan: 'Europe/Rome',
  lisbonne: 'Europe/Lisbon', portugal: 'Europe/Lisbon',
  amsterdam: 'Europe/Amsterdam', 'pays bas': 'Europe/Amsterdam',
  vienne: 'Europe/Vienna', autriche: 'Europe/Vienna',
  varsovie: 'Europe/Warsaw', pologne: 'Europe/Warsaw',
  prague: 'Europe/Prague', 'republique tcheque': 'Europe/Prague', tchequie: 'Europe/Prague',
  stockholm: 'Europe/Stockholm', suede: 'Europe/Stockholm',
  oslo: 'Europe/Oslo', norvege: 'Europe/Oslo',
  copenhague: 'Europe/Copenhagen', danemark: 'Europe/Copenhagen',
  helsinki: 'Europe/Helsinki', finlande: 'Europe/Helsinki',
  athenes: 'Europe/Athens', grece: 'Europe/Athens',
  moscou: 'Europe/Moscow', russie: 'Europe/Moscow', moscow: 'Europe/Moscow',
  kiev: 'Europe/Kyiv', kyiv: 'Europe/Kyiv', ukraine: 'Europe/Kyiv',
  istanbul: 'Europe/Istanbul', turquie: 'Europe/Istanbul',
  // Afrique
  dakar: 'Africa/Dakar', senegal: 'Africa/Dakar',
  abidjan: 'Africa/Abidjan', 'cote d ivoire': 'Africa/Abidjan', ivoire: 'Africa/Abidjan',
  bamako: 'Africa/Bamako', mali: 'Africa/Bamako',
  conakry: 'Africa/Conakry', guinee: 'Africa/Conakry',
  ouagadougou: 'Africa/Ouagadougou', 'burkina faso': 'Africa/Ouagadougou', burkina: 'Africa/Ouagadougou',
  cotonou: 'Africa/Porto_Novo', benin: 'Africa/Porto_Novo',
  lome: 'Africa/Lome', togo: 'Africa/Lome',
  lagos: 'Africa/Lagos', nigeria: 'Africa/Lagos', abuja: 'Africa/Lagos',
  accra: 'Africa/Accra', ghana: 'Africa/Accra',
  douala: 'Africa/Douala', yaounde: 'Africa/Douala', cameroun: 'Africa/Douala',
  kinshasa: 'Africa/Kinshasa', 'rd congo': 'Africa/Kinshasa', 'congo kinshasa': 'Africa/Kinshasa',
  nairobi: 'Africa/Nairobi', kenya: 'Africa/Nairobi',
  johannesburg: 'Africa/Johannesburg', 'afrique du sud': 'Africa/Johannesburg',
  'le cap': 'Africa/Johannesburg', 'cape town': 'Africa/Johannesburg', pretoria: 'Africa/Johannesburg',
  'le caire': 'Africa/Cairo', cairo: 'Africa/Cairo', egypte: 'Africa/Cairo',
  casablanca: 'Africa/Casablanca', maroc: 'Africa/Casablanca', rabat: 'Africa/Casablanca',
  alger: 'Africa/Algiers', algerie: 'Africa/Algiers',
  tunis: 'Africa/Tunis', tunisie: 'Africa/Tunis',
  // Afrique centrale, de l'Est et Océan Indien (ajouts)
  tchad: 'Africa/Ndjamena', 'n djamena': 'Africa/Ndjamena', ndjamena: 'Africa/Ndjamena', chad: 'Africa/Ndjamena',
  niger: 'Africa/Niamey', niamey: 'Africa/Niamey',
  centrafrique: 'Africa/Bangui', 'republique centrafricaine': 'Africa/Bangui', bangui: 'Africa/Bangui',
  gabon: 'Africa/Libreville', libreville: 'Africa/Libreville',
  congo: 'Africa/Brazzaville', brazzaville: 'Africa/Brazzaville', 'congo brazzaville': 'Africa/Brazzaville',
  'guinee equatoriale': 'Africa/Malabo', malabo: 'Africa/Malabo',
  mauritanie: 'Africa/Nouakchott', nouakchott: 'Africa/Nouakchott',
  burundi: 'Africa/Bujumbura', bujumbura: 'Africa/Bujumbura',
  rwanda: 'Africa/Kigali', kigali: 'Africa/Kigali',
  ouganda: 'Africa/Kampala', kampala: 'Africa/Kampala',
  tanzanie: 'Africa/Dar_es_Salaam', 'dar es salaam': 'Africa/Dar_es_Salaam',
  ethiopie: 'Africa/Addis_Ababa', 'addis abeba': 'Africa/Addis_Ababa',
  djibouti: 'Africa/Djibouti', somalie: 'Africa/Mogadishu', mogadiscio: 'Africa/Mogadishu',
  soudan: 'Africa/Khartoum', khartoum: 'Africa/Khartoum', libye: 'Africa/Tripoli', tripoli: 'Africa/Tripoli',
  angola: 'Africa/Luanda', luanda: 'Africa/Luanda',
  madagascar: 'Indian/Antananarivo', antananarivo: 'Indian/Antananarivo',
  comores: 'Indian/Comoro', moroni: 'Indian/Comoro', maurice: 'Indian/Mauritius',
  'sao tome': 'Africa/Sao_Tome', 'cap vert': 'Atlantic/Cape_Verde',
  gambie: 'Africa/Banjul', banjul: 'Africa/Banjul', 'sierra leone': 'Africa/Freetown', freetown: 'Africa/Freetown',
  liberia: 'Africa/Monrovia', monrovia: 'Africa/Monrovia',
  zambie: 'Africa/Lusaka', zimbabwe: 'Africa/Harare', mozambique: 'Africa/Maputo', namibie: 'Africa/Windhoek',
  // Asie / Moyen-Orient / Océanie / Indien
  tokyo: 'Asia/Tokyo', japon: 'Asia/Tokyo', japan: 'Asia/Tokyo',
  seoul: 'Asia/Seoul', 'coree du sud': 'Asia/Seoul', coree: 'Asia/Seoul',
  pekin: 'Asia/Shanghai', beijing: 'Asia/Shanghai', chine: 'Asia/Shanghai',
  'hong kong': 'Asia/Hong_Kong', taipei: 'Asia/Taipei', taiwan: 'Asia/Taipei',
  bangkok: 'Asia/Bangkok', thailande: 'Asia/Bangkok',
  singapour: 'Asia/Singapore', singapore: 'Asia/Singapore',
  'kuala lumpur': 'Asia/Kuala_Lumpur', malaisie: 'Asia/Kuala_Lumpur',
  jakarta: 'Asia/Jakarta', indonesie: 'Asia/Jakarta',
  manille: 'Asia/Manila', philippines: 'Asia/Manila',
  'new delhi': 'Asia/Kolkata', delhi: 'Asia/Kolkata', inde: 'Asia/Kolkata', india: 'Asia/Kolkata', mumbai: 'Asia/Kolkata',
  dubai: 'Asia/Dubai', douba: 'Asia/Dubai', 'emirats arabes unis': 'Asia/Dubai', uae: 'Asia/Dubai',
  'abu dhabi': 'Asia/Dubai', riyad: 'Asia/Riyadh', 'arabie saoudite': 'Asia/Riyadh',
  sydney: 'Australia/Sydney', australie: 'Australia/Sydney',
  melbourne: 'Australia/Melbourne',
  auckland: 'Pacific/Auckland', 'nouvelle zelande': 'Pacific/Auckland',
  reunion: 'Indian/Reunion', 'saint denis': 'Indian/Reunion',
  mayotte: 'Indian/Mayotte',
};

/** Fuseau + libellé pour une ville ou un pays. */
async function resolveZone(input) {
  const key = norm(input);
  if (TZ_TABLE[key]) return { tz: TZ_TABLE[key], label: String(input).trim() };
  let data;
  try {
    ({ data } = await axios.get('https://geocoding-api.open-meteo.com/v1/search', {
      params: { name: String(input).trim(), count: 1, language: 'fr', format: 'json' },
      timeout: 10000,
    }));
  } catch (error) {
    throw new Error('la recherche de ce lieu est indisponible pour le moment, réessaie dans un instant');
  }
  const hit = Array.isArray(data?.results) ? data.results[0] : null;
  if (!hit?.timezone) throw new Error(`« ${String(input).trim()} » est introuvable — vérifie l'orthographe`);
  return { tz: String(hit.timezone), label: [hit.name, hit.country].filter(Boolean).join(', ') };
}

/** Heure + date formatées dans un fuseau IANA. */
function formatZone(tz) {
  const now = new Date();
  const heure = new Intl.DateTimeFormat('fr-FR', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  const date = new Intl.DateTimeFormat('fr-FR', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(now);
  return { heure, date };
}

module.exports = {
  name: 'time',
  aliases: ['heure', 'fuseau'],
  resolveZone,
  formatZone,
  execute: async (sock, msg, args) => {
    const chatJid = msg.key.remoteJid;
    const reply = (text) => sock.sendMessage(chatJid, { text }, { quoted: msg });
    const place = args.join(' ').trim();
    if (!place) {
      return reply('🕐 Écris une ville ou un pays après *.time*.\n\nExemples : *.time Tchad* · *.time Paris* · *.time Haïti*');
    }
    try {
      const { tz, label } = await resolveZone(place);
      const { heure, date } = formatZone(tz);
      logger.debug?.(`[time] ${place} → ${tz} : ${heure}`);
      return reply(`🕐 Il est *${heure}* à « ${label} »\n📅 ${date} · fuseau ${tz}\n\n_TOUMAÏ MD_`);
    } catch (error) {
      return reply(`❌ ${error.message}\n\n_TOUMAÏ MD_`);
    }
  },
};
