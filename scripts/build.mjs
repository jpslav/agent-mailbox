// Bundles src/cli.ts (+ commander and the NATS client) into adapters/claude-code/dist/mbox.mjs, which is checked in so the
// plugin works without `npm install`. Also bundles the waiting-on-you plugin's doorbell and hooks
// (plugins/waiting-on-you/src/) into plugins/waiting-on-you/dist/, each one self-contained file:
// the desktop installer copies wou-bell.mjs out of the plugin folder.
import { build } from 'esbuild';
import { chmodSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outfile = path.join(root, 'adapters/claude-code/dist/mbox.mjs');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

await build({
  entryPoints: [path.join(root, 'src/cli.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  legalComments: 'none',
  // The bundle knows its own release (src/core/version.ts): the delivery daemon records it, and a
  // newer session-start hook takes delivery over from an older daemon.
  define: { __MBOX_VERSION__: JSON.stringify(version) },
  // commander is CommonJS and requires node builtins; give the ESM bundle a real `require`.
  banner: {
    js: "import { createRequire as __mbxCreateRequire } from 'node:module';\nconst require = __mbxCreateRequire(import.meta.url);",
  },
});
chmodSync(outfile, 0o755);
console.log(`built ${path.relative(root, outfile)}`);

// The waiting-on-you plugin has its own version line (its plugin.json), which the bell reports.
const wou = path.join(root, 'plugins/waiting-on-you');
const { version: wouVersion } = JSON.parse(
  readFileSync(path.join(wou, '.claude-plugin/plugin.json'), 'utf8'),
);
for (const [entry, out] of [
  ['src/bell.ts', 'dist/wou-bell.mjs'],
  ['src/hook.ts', 'dist/wou-hook.mjs'],
]) {
  const file = path.join(wou, out);
  await build({
    entryPoints: [path.join(wou, entry)],
    outfile: file,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    legalComments: 'none',
    define: { __WOU_VERSION__: JSON.stringify(wouVersion) },
    banner: { js: '#!/usr/bin/env node' },
  });
  chmodSync(file, 0o755);
  console.log(`built ${path.relative(root, file)}`);
}
