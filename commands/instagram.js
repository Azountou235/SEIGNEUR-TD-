// .ig — télécharge une publication ou un reel Instagram (même logique que .instagram)
const instagram = require('./instagram');

module.exports = {
  name: 'ig',
  aliases: ['insta'],
  description: 'Télécharge une publication/reel Instagram. Usage : .ig <lien>',
  execute: (sock, msg, args) => instagram.execute(sock, msg, args),
};
