'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {execFileSync, spawnSync} = require('node:child_process');

const {isDeepStrictEqual} = require('node:util');
const {compareFingerprints, configKeys, dependencyState, expected} = require('./environment-fingerprint.cjs');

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

function releaseValue(release, key) {
  const match = release?.match(new RegExp('^' + key + '=(.*)$', 'm'));
  return match?.[1].replace(/^"(.*)"$/, '$1') || null;
}

function browserInventory(root, browsersPath) {
  const browserFiles = [];
  const inputs = [['playwright-core', root], ...['chromium_headless_shell-1208', 'webkit-2248']
    .map((name) => [name, path.join(browsersPath, name)])];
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
  return sha(JSON.stringify(browserFiles));
}

const jsonFile = (filename) => JSON.parse(fs.readFileSync(filename, 'utf8'));

function collectFingerprint() {
  const readErrors = {};
  const probe = (name, read) => {
    try { return read(); }
    catch (error) { readErrors[name] = error.code ?? error.message; return null; }
  };
  const release = probe('release', () => fs.readFileSync('/etc/os-release', 'utf8'));
  const root = probe('playwright', () => path.dirname(require.resolve('playwright-core/package.json')));
  const metadata = root && probe('playwrightVersion', () => jsonFile(path.join(root, 'package.json')));
  const versions = root && probe('browserVersions', () => jsonFile(path.join(root, 'browsers.json')).browsers);
  const browser = (name) => {
    const row = Array.isArray(versions) ? versions.find((item) => item?.name === name) : null;
    return {version: row?.browserVersion ?? null, revision: row?.revision ?? null};
  };
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const explicitCache = browsersPath && path.isAbsolute(browsersPath);
  const packages = probe('dpkgInventory', () => execFileSync('/usr/bin/dpkg-query',
    ['-W', '-f=${binary:Package}\t${Version}\t${Status}\n'], inventoryCommand));
  const audit = probe('dpkgAudit', () => {
    const result = spawnSync('/usr/bin/dpkg', ['--audit'], inventoryCommand);
    if (result.error || result.status !== 0 || result.stderr?.trim()) {
      throw result.error ?? new Error('dpkg audit could not be verified');
    }
    return result.stdout;
  });
  const dependencies = packages === null ? null : probe('dependencies', () => dependencyState(packages, audit ?? ''));
  if (dependencies && audit === null) {
    dependencies.audit = null;
    if (dependencies.state === 'COMPLETE') dependencies.state = 'UNKNOWN';
  }
  return {
    schema: 3, scope: 'LOCAL_CONTROL', formalCiEquivalence: 'UNKNOWN',
    expected, release,
    userspace: {
      id: releaseValue(release, 'ID'), versionId: releaseValue(release, 'VERSION_ID'),
      version: releaseValue(release, 'VERSION')?.match(/^\d+(?:\.\d+)*/)?.[0] ?? null,
      architecture: probe('dpkgArchitecture', () => execFileSync('/usr/bin/dpkg',
        ['--print-architecture'], inventoryCommand).trim()),
    },
    kernel: {type: os.type(), release: os.release(), version: os.version(), arch: os.arch()},
    tools: {
      node: process.version, playwright: metadata?.version ?? null,
      npm: probe('npm', () => jsonFile(path.resolve(path.dirname(fs.realpathSync(process.execPath)),
        '../lib/node_modules/npm/package.json')).version ?? null),
    },
    browsers: {chromium: browser('chromium-headless-shell'), webkit: browser('webkit')},
    nodeSha256: probe('nodeSha256', () => shaFile(process.execPath)),
    dependencies: dependencies ?? {state: audit?.trim() ? 'INCOMPLETE' : 'UNKNOWN', packages: null, audit, incomplete: null},
    browserInventorySha256: root && explicitCache ?
      probe('browserInventory', () => browserInventory(root, browsersPath)) : null,
    executables: Object.fromEntries(Object.entries({
      chromium: browserExecutables.chromium.relative,
      webkit: browserExecutables.webkit.relative,
      webkitWrapper: 'webkit-2248/minibrowser-wpe/MiniBrowser',
      webkitDispatch: 'webkit-2248/pw_run.sh',
    }).map(([name, relative]) => [name, explicitCache ?
      probe('executables.' + name, () => shaFile(path.join(browsersPath, relative))) : null])),
    config: Object.fromEntries(configKeys.map((key) => [key, process.env[key] ?? null])),
    readErrors,
  };
}

function checkLocalPreconditions(current) {
  if (process.platform !== 'linux' || current.kernel.arch !== 'x64' || current.userspace.id !== 'ubuntu' ||
      current.userspace.versionId !== '24.04' || current.userspace.architecture !== 'amd64') {
    throw new Error('Ubuntu 24.04 x64 required');
  }
  if (current.tools.node !== expected.node) throw new Error('Node.js version mismatch');
  if (current.tools.playwright !== expected.playwright || current.browsers.webkit.revision !== expected.webkit ||
      current.browsers.chromium.revision !== expected.chromium) throw new Error('Playwright distribution mismatch');
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'PLAYWRIGHT_HOST_PLATFORM_OVERRIDE', 'PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS']) {
    if (process.env[key]) throw new Error('unsupported inherited setting: ' + key);
  }
  if (!current.config.PLAYWRIGHT_BROWSERS_PATH || !path.isAbsolute(current.config.PLAYWRIGHT_BROWSERS_PATH)) {
    throw new Error('explicit absolute browser cache required');
  }
}

function localFingerprintHash(current, approved) {
  // The launch check precedes runtime capture, which has its own file comparison.
  const {runtime: currentRuntime, ...prelaunch} = current;
  const checked = compareFingerprints(prelaunch, prelaunch);
  if (checked.identity !== 'MATCH') {
    throw new Error('T4A_BASELINE incomplete: ' + Object.keys(checked.checks).filter((key) =>
      checked.checks[key] !== 'MATCH').join(', '));
  }
  if (approved?.schema === 2) {
    // Existing approvals still pin their original fields for a local control.
    const legacy = {schema: 2, scope: current.scope, formalCiEquivalence: current.formalCiEquivalence,
      expected: current.expected, release: current.release, kernel: current.kernel, nodeSha256: current.nodeSha256,
      dependencies: current.dependencies, browserInventorySha256: current.browserInventorySha256, config: current.config};
    if (!isDeepStrictEqual(legacy, approved)) throw new Error('T4A_BASELINE mismatch');
    return sha(JSON.stringify(legacy));
  }
  const {runtime: approvedRuntime, ...approvedPrelaunch} = approved ?? {};
  const comparison = compareFingerprints(prelaunch, approvedPrelaunch);
  if (approved?.scope !== 'LOCAL_CONTROL' || approved.formalCiEquivalence !== 'UNKNOWN' ||
      !isDeepStrictEqual(approved.expected, expected) || comparison.identity !== 'MATCH') {
    throw new Error('T4A_BASELINE mismatch: ' + Object.keys(comparison.checks).filter((key) =>
      comparison.checks[key] !== 'MATCH').join(', '));
  }
  const {readErrors: unused, ...record} = prelaunch;
  return sha(JSON.stringify(record));
}

function assertReference(current, approvedPath, label) {
  if (!approvedPath || !path.isAbsolute(approvedPath)) throw new Error('absolute ' + label + ' required');
  const approved = JSON.parse(fs.readFileSync(approvedPath, 'utf8'));
  if (JSON.stringify(current) !== JSON.stringify(approved)) throw new Error(label + ' mismatch');
  return sha(JSON.stringify(current));
}

function assertBaseline() {
  const approvedPath = process.env.T4A_BASELINE;
  if (!approvedPath || !path.isAbsolute(approvedPath)) throw new Error('absolute T4A_BASELINE required');
  const current = collectFingerprint();
  checkLocalPreconditions(current);
  return localFingerprintHash(current, jsonFile(approvedPath));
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
    const [command, first, second, third] = process.argv.slice(2);
    if (command === '--compare-local' || command === '--compare-ci') {
      if (!first || !second || third) throw new Error('specify current and reference fingerprint files');
      const scope = command === '--compare-ci' ? 'FORMAL_CI' : 'LOCAL_CONTROL';
      process.stdout.write(JSON.stringify(compareFingerprints(jsonFile(first), jsonFile(second), {scope}), null, 2) + '\n');
    } else {
      if (!command || Boolean(first) !== Boolean(second) || third) {
        throw new Error('specify a new fingerprint file and optionally both archived runtime references');
      }
      const fingerprint = collectFingerprint();
      if (first) fingerprint.runtime = {chromium: jsonFile(first), webkit: jsonFile(second)};
      fs.writeFileSync(command, JSON.stringify(fingerprint, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {assertBaseline, captureRuntime, dependencyState, localFingerprintHash, ownedDescendants, verifyRuntime};
