// Renders public/icon*.svg to the PNG sizes the web manifest and iOS need.
// Not part of the build: run it by hand after editing the SVGs.
//   npm i --no-save puppeteer-core   (anywhere resolvable)
//   CHROME=/path/to/chrome node apps/web/scripts/generate-icons.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const pub = new URL('../public/', import.meta.url);
const jobs = [
  ['icon.svg', 'icons/icon-192.png', 192],
  ['icon.svg', 'icons/icon-512.png', 512],
  ['icon-maskable.svg', 'icons/icon-maskable-512.png', 512],
  // iOS applies its own corner mask, so it gets the full-bleed square.
  ['icon-maskable.svg', 'apple-touch-icon.png', 180],
];
const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true });
for (const [src, out, size] of jobs) {
  const page = await browser.newPage();
  await page.setViewport({ width: size, height: size });
  const svg = readFileSync(new URL(src, pub), 'utf8').replace('<svg ', `<svg width="${size}" height="${size}" `);
  await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`);
  await page.screenshot({ path: fileURLToPath(new URL(out, pub)), omitBackground: true });
  await page.close();
}
await browser.close();
