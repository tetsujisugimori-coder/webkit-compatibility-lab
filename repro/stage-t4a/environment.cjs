'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');

const expected = {node: 'v24.22.3', playwright: '1.58.2', webkit: '2248', chromium: '1208'};
const configKeys = ['PLAYWRIGHT_BROWSERS_PATH', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR'];
const sha = (value) => createHash('sha256').update(value).digest('hex');
const shaFile = (filename) => {
  const hash = createHash('sha256');
  const block = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(filename, 'r');
  try {
    let amount;
    while ((amount = fs.readSync(fd, block, 0, block.length, null))) hash.update(block.subarray(0, amount));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
};

function baseline() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Ubuntu 24.04 x64 required');
  const release = fs.readFileSync('/etc/os-release', 'utf8');
  if (!/^ID=ubuntu$/m.test(release) || !/^VERSION_ID="?24\.04"?$/m.test(release)) {
    throw new Error('Ubuntu 24.04 x64 required');
  }
  if (process.version !== expected.node) throw new Error('Node.js version mismatch');
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'PLAYWRIGHT_HOST_PLATFORM_OVERRIDE', 'PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS']) {
    if (process.env[key]) throw new Error('unsupported inherited setting: ' + key);
  }
  const metadata = require('playwright-core/package.json');
  const root = path.dirname(require.resolve('playwright-core/package.json'));
  const versions = require(path.join(root, 'browsers.json')).browsers;
  if (metadata.version !== expected.playwright || versions.find((row) => row.name === 'webkit')?.revision !== expected.webkit ||
      versions.find((row) => row.name === 'chromium-headless-shell')?.revision !== expected.chromium) {
    throw new Error('Playwright distribution mismatch');
  }
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!browsersPath || !path.isAbsolute(browsersPath)) throw new Error('explicit absolute browser cache required');
  const packages = execFileSync('/usr/bin/dpkg-query', ['-W', '-f=${binary:Package}\t${Version}\n'], {encoding: 'utf8'});
  const browserFiles = [];
  const inputs = [['playwright-core', root], ...['chromium_headless_shell-1208', 'webkit-2248'].map((name) => [name, path.join(browsersPath, name)])];
  for (const [name, directory] of inputs) {
    const entries = fs.readdirSync(directory, {recursive: true}).sort();
    for (const relative of entries) {
      const filename = path.join(directory, relative);
      const stat = fs.lstatSync(filename);
      if (stat.isFile()) browserFiles.push([name, relative, stat.mode, shaFile(filename)]);
      else if (stat.isSymbolicLink()) {
        const resolved = fs.realpathSync(filename);
        if (!resolved.startsWith(fs.realpathSync(directory) + path.sep)) throw new Error('browser cache link escapes inventory');
        browserFiles.push([name, relative, 'symlink', fs.readlinkSync(filename)]);
      }
    }
    if (!browserFiles.some(([engine]) => engine === name)) throw new Error('empty browser cache');
  }
  return {
    expected, release, nodeSha256: shaFile(process.execPath),
    packageInventorySha256: sha(packages.split('\n').sort().join('\n')),
    browserInventorySha256: sha(JSON.stringify(browserFiles)),
    config: Object.fromEntries(configKeys.map((key) => [key, process.env[key] ?? null])),
  };
}

function assertBaseline() {
  const current = baseline();
  const approvedPath = process.env.T4A_BASELINE;
  if (!approvedPath || !path.isAbsolute(approvedPath)) throw new Error('absolute T4A_BASELINE required');
  const approved = JSON.parse(fs.readFileSync(approvedPath, 'utf8'));
  if (JSON.stringify(current) !== JSON.stringify(approved)) throw new Error('T4-A fingerprint mismatch');
  return sha(JSON.stringify(current));
}

if (require.main === module) {
  try {
    const destination = process.argv[2];
    if (!destination) throw new Error('specify a new fingerprint file');
    fs.writeFileSync(destination, JSON.stringify(baseline(), null, 2) + '\n', {flag: 'wx', mode: 0o600});
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {assertBaseline};
