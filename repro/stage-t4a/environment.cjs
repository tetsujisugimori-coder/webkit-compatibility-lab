'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync, spawnSync} = require('node:child_process');

const expected = {node: 'v24.22.3', playwright: '1.58.2', webkit: '2248', chromium: '1208'};
const configKeys = [
  'PLAYWRIGHT_BROWSERS_PATH', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY',
  'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_DATA_DIRS', 'HOME', 'GIO_EXTRA_MODULES',
  'GST_PLUGIN_PATH', 'GST_PLUGIN_SYSTEM_PATH',
];
const inventoryCommand = {encoding: 'utf8', env: {PATH: '/usr/bin:/bin', LC_ALL: 'C'}};
const browserExecutables = {
  chromium: {
    relative: 'chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell',
    sha256: '27e55cc30e487493b89b663085d6deeb0707be201a568657c922fac9076c317c',
    buildId: 'b803587dde11f7656916da45e4d4adc074064d6d',
  },
  webkit: {
    relative: 'webkit-2248/minibrowser-wpe/bin/MiniBrowser',
    sha256: '632e3318e16d8b906d5803bf205d2f1bc3140ebfa9dfed2297088dbaf050f9a9',
    buildId: '68e6d69c51ec92aa6bae41424cc8501e2d37c0bd',
  },
};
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

function dependencyState(inventory, audit) {
  const packages = inventory.trimEnd().split('\n').map((row) => {
    const [name, version, status, ...extra] = row.split('\t');
    if (!name || !version || extra.length || !/^(unknown|install|hold|deinstall|purge) (ok|reinstreq) (not-installed|config-files|half-installed|unpacked|half-configured|triggers-awaited|triggers-pending|installed)$/.test(status ?? '')) {
      throw new Error('invalid dpkg inventory row');
    }
    return {name, version, status};
  });
  if (new Set(packages.map(({name}) => name)).size !== packages.length) {
    throw new Error('duplicate dpkg inventory entry');
  }
  packages.sort((a, b) => a.name < b.name ? -1 : Number(a.name !== b.name));
  const incomplete = packages.filter(({status}) => !/^\S+ ok installed$|^(unknown|deinstall|purge) ok (config-files|not-installed)$/.test(status));
  return {state: incomplete.length || audit.trim() ? 'INCOMPLETE' : 'COMPLETE', incomplete, audit, packages};
}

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
  const packages = execFileSync('/usr/bin/dpkg-query', ['-W', '-f=${binary:Package}\t${Version}\t${Status}\n'], inventoryCommand);
  const audit = execFileSync('/usr/bin/dpkg', ['--audit'], inventoryCommand);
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
    schema: 2, scope: 'LOCAL_CONTROL', formalCiEquivalence: 'UNKNOWN',
    expected, release, kernel: {type: os.type(), release: os.release(), version: os.version(), arch: os.arch()},
    nodeSha256: shaFile(process.execPath),
    dependencies: dependencyState(packages, audit),
    browserInventorySha256: sha(JSON.stringify(browserFiles)),
    config: Object.fromEntries(configKeys.map((key) => [key, process.env[key] ?? null])),
  };
}

function assertReference(current, approvedPath, label) {
  if (!approvedPath || !path.isAbsolute(approvedPath)) throw new Error('absolute ' + label + ' required');
  const approved = JSON.parse(fs.readFileSync(approvedPath, 'utf8'));
  if (JSON.stringify(current) !== JSON.stringify(approved)) throw new Error(label + ' mismatch');
  return sha(JSON.stringify(current));
}

function assertBaseline() {
  return assertReference(baseline(), process.env.T4A_BASELINE, 'T4A_BASELINE');
}

function readIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('positive PID required');
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/ +/);
  if (!/^\d+$/.test(fields[19] ?? '')) throw new Error('invalid process start identity');
  return {
    pid, parentPid: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]),
    startTicks: fields[19],
  };
}

function ownedDescendants(rootPid) {
  const root = readIdentity(rootPid);
  const children = new Map();
  for (const name of fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))) {
    try {
      const identity = readIdentity(Number(name));
      const siblings = children.get(identity.parentPid) ?? [];
      siblings.push(identity.pid);
      children.set(identity.parentPid, siblings);
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  }
  const descendants = [rootPid];
  const visited = new Set(descendants);
  for (const pid of descendants) {
    for (const descendant of children.get(pid) ?? []) {
      if (visited.has(descendant)) throw new Error('inconsistent process ancestry');
      visited.add(descendant);
      descendants.push(descendant);
    }
  }
  if (root.startTicks !== readIdentity(rootPid).startTicks) throw new Error('descendant root changed');
  return descendants.sort((a, b) => a - b);
}

function mapIdentity(info) {
  const major = ((info.dev >> 8n) & 0xfffn) | ((info.dev >> 32n) & 0xfffff000n);
  const minor = (info.dev & 0xffn) | ((info.dev >> 12n) & 0xffffff00n);
  return {inode: info.ino.toString(), device: major.toString(16) + ':' + minor.toString(16)};
}

function sameFile(a, b) {
  return a.ino === b.ino && a.dev === b.dev && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readMapping(filename, identity) {
  const fd = fs.openSync(filename, 'r');
  const block = Buffer.alloc(1024 * 1024);
  try {
    const before = fs.fstatSync(fd, {bigint: true});
    const actual = mapIdentity(before);
    if (identity.inode !== actual.inode || identity.device !== actual.device || !before.isFile()) {
      throw new Error('executable map disagrees with backing file: ' + filename);
    }
    const header = fs.readSync(fd, block, 0, 4, 0);
    if (header !== 4 || block.subarray(0, 4).toString('hex') !== '7f454c46') return null;
    const hash = createHash('sha256');
    let count;
    while ((count = fs.readSync(fd, block, 0, block.length, null))) hash.update(block.subarray(0, count));
    if (!sameFile(before, fs.fstatSync(fd, {bigint: true})) ||
        !sameFile(before, fs.statSync(filename, {bigint: true}))) {
      throw new Error('executable backing file changed during read: ' + filename);
    }
    return {...actual, stat: before, bytes: Number(before.size), sha256: hash.digest('hex')};
  } finally {
    fs.closeSync(fd);
  }
}

function processMappings(pid) {
  const root = `/proc/${pid}`;
  const process = readIdentity(pid);
  const executable = fs.readlinkSync(root + '/exe');
  const executableStat = fs.statSync(root + '/exe', {bigint: true});
  const maps = fs.readFileSync(root + '/maps', 'utf8');
  const after = readIdentity(pid);
  if (process.startTicks !== after.startTicks ||
      !sameFile(executableStat, fs.statSync(root + '/exe', {bigint: true}))) {
    throw new Error('process changed during mapping sample: ' + pid);
  }
  return {...process, executable, executableStat, maps};
}

function mappedFiles(maps) {
  const files = new Map();
  const unverified = new Set();
  for (const line of maps.trimEnd().split('\n')) {
    const row = line.match(/^\S+\s+\S{2}x[ps]\s+\S+\s+([\da-f]+):([\da-f]+)\s+(\d+)(?:\s+(.*))?$/);
    if (!row) continue;
    const [, major, minor, inode, backing] = row;
    if (!backing || !backing.startsWith('/')) {
      unverified.add(backing ?? '[anonymous]');
      continue;
    }
    if (backing.startsWith('/memfd:')) {
      unverified.add(backing);
      continue;
    }
    if (inode === '0' || backing.endsWith(' (deleted)')) {
      throw new Error('unavailable executable file backing: ' + backing);
    }
    const device = BigInt('0x' + major).toString(16) + ':' + BigInt('0x' + minor).toString(16);
    const previous = files.get(backing);
    if (previous && (previous.inode !== inode || previous.device !== device)) {
      throw new Error('conflicting executable backing identities: ' + backing);
    }
    files.set(backing, {inode, device});
  }
  return {files, unverified: [...unverified].sort()};
}

function captureRuntime(pids, {engine}) {
  if (!Object.hasOwn(browserExecutables, engine) || !Array.isArray(pids) || !pids.includes(process.pid) ||
      new Set(pids).size !== pids.length) throw new TypeError('unique owned PID list including observer required');
  const pin = browserExecutables[engine];
  const browserPath = path.join(fs.realpathSync(process.env.PLAYWRIGHT_BROWSERS_PATH), pin.relative);
  const files = new Map();
  const executables = new Map();
  const executableNotes = {};
  const processes = pids.map(processMappings).map(({maps, executableStat, ...identity}) => {
    const mappings = mappedFiles(maps);
    const verified = [];
    for (const [filename, expected] of mappings.files) {
      const record = files.get(filename) ?? readMapping(filename, expected);
      if (!record) continue;
      if (record.inode !== expected.inode || record.device !== expected.device) {
        throw new Error('inconsistent executable backing file: ' + filename);
      }
      files.set(filename, record);
      verified.push(filename);
    }
    const executable = files.get(identity.executable);
    if (!executable || !verified.includes(identity.executable) || !sameFile(executable.stat, executableStat)) {
      throw new Error('process executable has no verified ELF mapping: ' + identity.pid);
    }
    if (!executables.has(identity.executable)) {
      const notes = spawnSync('/usr/bin/readelf', ['-n', identity.executable], inventoryCommand);
      const buildId = notes.stdout?.match(/Build ID: ([\da-f]+)/i)?.[1];
      if (notes.status !== 0 || !buildId || !sameFile(executable.stat, fs.statSync(identity.executable, {bigint: true}))) {
        throw new Error('unable to verify executable Build ID: ' + identity.executable);
      }
      if (notes.stderr) executableNotes[identity.executable] = notes.stderr;
      executables.set(identity.executable, {sha256: executable.sha256, buildId});
    }
    return {...identity, files: verified.sort(), unverifiedExecutableMappings: mappings.unverified};
  });
  const browser = executables.get(browserPath);
  if (!browser || browser.sha256 !== pin.sha256 || browser.buildId !== pin.buildId) {
    throw new Error('pinned browser executable was not observed');
  }
  const fileRows = [...files.keys()].sort().map((name) => {
    const {stat: unused, ...record} = files.get(name);
    return {path: name, ...record};
  });
  const reference = {
    schema: 1, scope: 'SAMPLED_FILE_BACKED_EXECUTABLE_ELF', formalCiEquivalence: 'UNKNOWN', engine,
    executables: [...executables.keys()].sort().map((name) => ({path: name, ...executables.get(name)})),
    files: fileRows.map(({path, bytes, sha256}) => ({path, bytes, sha256})),
  };
  return {reference, processes, files: fileRows, executableNotes};
}

function verifyRuntime(runtime, approvedPath) {
  return assertReference(runtime.reference, approvedPath, 'T4A_RUNTIME_REFERENCE');
}

if (require.main === module) {
  try {
    const destination = process.argv[2];
    if (!destination) throw new Error('specify a new fingerprint file');
    fs.writeFileSync(destination, JSON.stringify(baseline(), null, 2) + '\n', {flag: 'wx', mode: 0o600});
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {assertBaseline, captureRuntime, dependencyState, ownedDescendants, verifyRuntime};
