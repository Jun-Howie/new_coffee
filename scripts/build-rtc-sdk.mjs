import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [archive, buildWorkspace] = process.argv.slice(2);
if (!archive || !buildWorkspace) {
  throw new Error('Usage: node scripts/build-rtc-sdk.mjs <Bearista SDK tarball> <workspace containing esbuild and msgpack>');
}
const expected = '76f95de353290e776cc6d6db3ce49b9881b79db1d2707b3e1127f8f3e9d6d7cf';
const hash = createHash('sha256').update(await readFile(archive)).digest('hex');
if (hash !== expected) throw new Error('SDK tarball SHA-256 does not match the Bearista pin.');

const workspace = resolve(buildWorkspace);
const require = createRequire(resolve(workspace, 'package.json'));
const { build, version } = require('esbuild');
const msgpackVersion = require('@msgpack/msgpack/package.json').version;
if (version !== '0.27.3' || msgpackVersion !== '3.1.3') {
  throw new Error('Expected esbuild 0.27.3 and @msgpack/msgpack 3.1.3 for the reproducible bundle.');
}
const license = await readFile(resolve(workspace, 'node_modules/@msgpack/msgpack/LICENSE'), 'utf8');
await build({
  stdin: {
    contents: execFileSync('tar', ['-xOf', archive, 'package/dist/index.js'], { encoding: 'utf8' }),
    sourcefile: 'digital-human-web-sdk-0.2.3-rt261021.0.js',
    resolveDir: workspace,
  },
  outfile: fileURLToPath(new URL('../src/coffee_helper/static/rtc-sdk.js', import.meta.url)),
  bundle: true,
  target: 'es2022',
  format: 'esm',
  platform: 'browser',
  legalComments: 'inline',
  banner: {js: `/*! Bearista-pinned digital-human-web-sdk 0.2.3-rt261021.0; bundled with @msgpack/msgpack 3.1.3.\n${license.replace('*/', '* /')}\n*/`},
});

const codecs = new URL('../src/coffee_helper/static/audio-codecs/', import.meta.url);
await mkdir(codecs, {recursive: true});
const codecFiles = [
  'codec-worker.js', 'libav-6.10.9.0-xiaoke.mjs', 'libav-6.10.9.0-xiaoke.wasm.mjs',
  'libav-6.10.9.0-xiaoke.wasm.wasm', 'LICENSE-libav.md', 'LICENSES.txt', 'build-manifest.json',
];
for (const name of codecFiles) {
  const data = execFileSync('tar', ['-xOf', archive, 'package/dist/audio-codecs/' + name], {maxBuffer: 16 * 1024 * 1024});
  await writeFile(new URL(name, codecs), data);
}
