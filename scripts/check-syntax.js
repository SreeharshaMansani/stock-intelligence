'use strict';
const { existsSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
function scripts(directory) {
  return readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return ['node_modules', '.wrangler'].includes(entry.name) ? [] : scripts(file);
    return entry.name.endsWith('.js') ? [file] : [];
  });
}
const files = ['index.js', 'dashboard-server.js',
  ...['src', 'scripts', 'cloudflare-worker'].flatMap(scripts),
  ...['tests', 'public'].filter(directory => existsSync(path.join(root, directory))).flatMap(scripts)];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' });
  if (result.error || result.status !== 0) {
    console.error('Syntax check failed: ' + file);
    process.exit(1);
  }
}
console.log(`Syntax checks passed for ${files.length} JavaScript files.`);
