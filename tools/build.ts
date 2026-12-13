/**
 * Bundle what gets distributed:
 *   dist/rox-verify.mjs   the CLI as one file, needs only Node
 *   dist/verify-api.mjs  the HTTP API as one file
 *   dist/relayer.mjs      the relayer as one file
 *   dist/verify-web/      the static verify page
 */
import { cpSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

process.chdir(new URL('..', import.meta.url).pathname);
rmSync('dist', { recursive: true, force: true });

await build({
  entryPoints: { 'rox-verify': 'packages/verifier/src/cli.ts', 'verify-api': 'packages/verifier/src/api-main.ts', relayer: 'packages/relayer/src/main.ts' },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['pg-native'],
  // CommonJS dependencies inside an ES module bundle still call require().
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
await build({
  entryPoints: ['apps/verify-web/src/main.ts'],
  outfile: 'dist/verify-web/main.js',
  bundle: true,
  minify: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
for (const f of ['index.html', 'style.css', 'config.json']) cpSync(`apps/verify-web/${f}`, `dist/verify-web/${f}`);
console.log('built dist/');
