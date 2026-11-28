// Makes the app's icon files from assets/icon.svg: icon.png (256px) and icon.ico (16 to 256px, PNG-compressed).
// Run from gui/: node scripts/icon.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const assets = fileURLToPath(new URL('../assets/', import.meta.url));
const svg = readFileSync(assets + 'icon.svg');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

// Drawn at a high density and scaled down, so the small sizes stay crisp.
const png = (px) => sharp(svg, { density: 72 * Math.max(1, (px * 4) / 256) }).resize(px, px).png().toBuffer();
const pngs = await Promise.all(SIZES.map(png));

writeFileSync(assets + 'icon.png', pngs[SIZES.indexOf(256)]);

/** An ICO: a 6-byte header, a 16-byte entry per image, then the PNGs themselves. */
function ico(sizes, images) {
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((px, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(px >= 256 ? 0 : px, e);
    head.writeUInt8(px >= 256 ? 0 : px, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(images[i].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([head, ...images]);
}
writeFileSync(assets + 'icon.ico', ico(SIZES, pngs));
console.log(`icon.png and icon.ico (${SIZES.join(', ')}px) written`);

// The website's icons (scout/public), from the same drawing.
const site = fileURLToPath(new URL('../../public/', import.meta.url));
writeFileSync(site + 'favicon.svg', svg);
writeFileSync(site + 'icon.png', await png(512));
const fav = [16, 32, 48];
writeFileSync(site + 'favicon.ico', ico(fav, await Promise.all(fav.map(png))));
// iOS fills transparency with black and rounds the corners itself, so the touch icon sits on the site's dark ground.
const touch = await png(140);
writeFileSync(site + 'apple-touch-icon.png', await sharp({ create: { width: 180, height: 180, channels: 3, background: '#14120b' } }).composite([{ input: touch, top: 20, left: 20 }]).png().toBuffer());
console.log('public/favicon.svg, favicon.ico, icon.png and apple-touch-icon.png written');
