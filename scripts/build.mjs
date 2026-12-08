import { rm, mkdir, copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const rootDir = resolve(import.meta.dirname, '..');
const distDir = resolve(rootDir, 'dist');

await rm(distDir, { recursive: true, force: true });
await mkdir(resolve(distDir, 'content'), { recursive: true });
await mkdir(resolve(distDir, 'background'), { recursive: true });
await mkdir(resolve(distDir, 'popup'), { recursive: true });
await mkdir(resolve(distDir, 'icons'), { recursive: true });

await Promise.all([
  build({
    entryPoints: [resolve(rootDir, 'src/content/index.ts')],
    outfile: resolve(distDir, 'content/index.js'),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(rootDir, 'src/background/index.ts')],
    outfile: resolve(distDir, 'background/index.js'),
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(rootDir, 'src/popup/index.ts')],
    outfile: resolve(distDir, 'popup/index.js'),
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    sourcemap: false,
  }),
]);

await Promise.all([
  copyFile(resolve(rootDir, 'manifest.json'), resolve(distDir, 'manifest.json')),
  copyFile(resolve(rootDir, 'src/popup/popup.html'), resolve(distDir, 'popup/popup.html')),
  copyFile(resolve(rootDir, 'src/popup/popup.css'), resolve(distDir, 'popup/popup.css')),
  ...[16, 32, 48, 128].map((size) =>
    copyFile(resolve(rootDir, `icons/icon-${size}.png`), resolve(distDir, `icons/icon-${size}.png`)),
  ),
]);

console.log('Built Chrome MV3 extension into dist/');
