/**
 * Bundle what gets distributed:
 *   dist/rox-verify.mjs   the CLI as one file, needs only Node
 *   dist/verify-api.mjs  the HTTP API as one file
 *   dist/relayer.mjs      the relayer as one file
 */
import { rmSync } from 'node:fs';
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
console.log('built dist/');
