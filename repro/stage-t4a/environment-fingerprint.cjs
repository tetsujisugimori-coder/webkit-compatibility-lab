'use strict';

const {isDeepStrictEqual} = require('node:util');

const expected = {node: 'v24.22.3', playwright: '1.58.2', webkit: '2248', chromium: '1208'};
const configKeys = [
  'PLAYWRIGHT_BROWSERS_PATH', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'LANG', 'LC_ALL', 'TZ', 'DISPLAY',
  'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_DATA_DIRS', 'HOME', 'GIO_EXTRA_MODULES',
  'GST_PLUGIN_PATH', 'GST_PLUGIN_SYSTEM_PATH',
];
const statusPattern = /^(unknown|install|hold|deinstall|purge) (ok|reinstreq) (not-installed|config-files|half-installed|unpacked|half-configured|triggers-awaited|triggers-pending|installed)$/;
const configuredPattern = /^\S+ ok installed$|^(unknown|deinstall|purge) ok (config-files|not-installed)$/;
const text = (value) => typeof value === 'string' && value.trim() !== '' &&
  !/^(?:unknown|unavailable|not_tested|n\/a)$/i.test(value.trim());
const matches = (pattern) => (value) => text(value) && pattern.test(value);
const numericVersion = matches(/^\d+(?:\.\d+){1,3}$/);
const toolVersion = matches(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
const architecture = matches(/^(?:amd64|x64|ia32|i386|arm64|armhf|arm|ppc64el|ppc64|s390x|riscv64|loong64|mips64el|mips64|mips|mipsel)$/);
const sha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const buildId = (value) => typeof value === 'string' && /^(?:[a-f0-9]{2})+$/.test(value);
const sortBy = (key) => (a, b) => a[key] < b[key] ? -1 : Number(a[key] !== b[key]);

function packageRecord(row) {
  return text(row?.name) && !/[\t\r\n]/.test(row.name) && text(row.version) && !/[\t\r\n]/.test(row.version) && typeof row.status === 'string' && statusPattern.test(row.status);
}

function uniqueRecords(rows, key, valid) {
  return Array.isArray(rows) && rows.length > 0 && rows.every(valid) &&
    new Set(rows.map((row) => row[key])).size === rows.length;
}

function dependencyState(inventory, audit) {
  if (typeof inventory !== 'string' || typeof audit !== 'string') throw new Error('dpkg evidence unavailable');
  const packages = inventory.trimEnd().split('\n').map((row) => {
    const [name, version, status, ...extra] = row.split('\t');
    if (extra.length || !packageRecord({name, version, status})) throw new Error('invalid dpkg inventory row');
    return {name, version, status};
  });
  if (!uniqueRecords(packages, 'name', packageRecord)) throw new Error('duplicate dpkg inventory entry');
  packages.sort(sortBy('name'));
  const incomplete = packages.filter(({status}) => !configuredPattern.test(status));
  return {state: incomplete.length || audit.trim() ? 'INCOMPLETE' : 'COMPLETE', incomplete, audit, packages};
}

function validatedDependencies(value) {
  if (!value || (typeof value.audit !== 'string' && value.audit !== null)) return null;
  if (value.packages === null) {
    const state = value.audit?.trim() ? 'INCOMPLETE' : 'UNKNOWN';
    return value.state === state && value.incomplete === null ? value : null;
  }
  if (!uniqueRecords(value.packages, 'name', packageRecord)) return null;
  const result = dependencyState(value.packages.map(({name, version, status}) => [name, version, status].join('\t')).join('\n'), value.audit ?? '');
  if (result.state === 'COMPLETE' && value.audit === null) result.state = 'UNKNOWN';
  result.audit = value.audit;
  if (value.state !== result.state || !Array.isArray(value.incomplete) || !value.incomplete.every(packageRecord) ||
      !isDeepStrictEqual([...value.incomplete].sort(sortBy('name')), result.incomplete)) return null;
  return result;
}

function validatedRuntime(value, engine, profile) {
  if (value?.schema !== 1 || value.scope !== 'SAMPLED_FILE_BACKED_EXECUTABLE_ELF' || value.engine !== engine ||
      !uniqueRecords(value.executables, 'path', (row) => text(row?.path) && sha256(row.sha256) && buildId(row.buildId)) ||
      !uniqueRecords(value.files, 'path', (row) => text(row?.path) && sha256(row.sha256) &&
        Number.isSafeInteger(row.bytes) && row.bytes > 0)) return null;
  const hashes = new Map(value.files.map((row) => [row.path, row.sha256]));
  const executableHashes = new Set(value.executables.map((row) => row.sha256));
  if (value.executables.some((row) => hashes.get(row.path) !== row.sha256) ||
      !executableHashes.has(profile.executables?.[engine]) || !executableHashes.has(profile.nodeSha256)) return null;
  return {executables: [...value.executables].sort(sortBy('path')), files: [...value.files].sort(sortBy('path'))};
}

function validatedCiSource(reference) {
  const source = reference?.source;
  return reference?.scope === 'FORMAL_CI_REFERENCE' && typeof source?.repository === 'string' &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source.repository) &&
    [source.runId, source.jobId].every((id) => typeof id === 'string' && /^[1-9]\d*$/.test(id));
}

function compareFingerprints(current, reference, {scope = 'LOCAL_CONTROL'} = {}) {
  if (!['LOCAL_CONTROL', 'FORMAL_CI'].includes(scope)) throw new TypeError('unknown comparison scope');
  const inputs = [current, reference].map((value) => value?.schema === 3 ? value : {});
  const dependencies = inputs.map((value) => validatedDependencies(value.dependencies));
  const checks = {};
  function check(name, read, valid = text) {
    const [left, right] = inputs.map(read);
    checks[name] = !valid(left) || !valid(right) ? 'UNKNOWN' : isDeepStrictEqual(left, right) ? 'MATCH' : 'MISMATCH';
  }
  const fields = {
    userspace: {id: matches(/^[a-z0-9][a-z0-9_-]*$/), versionId: numericVersion,
      version: numericVersion, architecture},
    kernel: {type: matches(/^Linux$/), release: matches(/^\d+\.\d+\.\d+[^\s]*$/),
      version: text, arch: architecture},
    tools: {node: matches(/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/), npm: toolVersion, playwright: toolVersion},
  };
  for (const [section, validators] of Object.entries(fields)) {
    for (const [key, valid] of Object.entries(validators)) {
      check(section + '.' + key, (value) => value[section]?.[key], valid);
    }
  }
  for (const engine of ['chromium', 'webkit']) {
    for (const key of ['version', 'revision']) {
      const valid = key === 'version' ? numericVersion : matches(/^[1-9]\d*$/);
      check('browsers.' + engine + '.' + key, (value) => value.browsers?.[engine]?.[key], valid);
    }
  }
  for (const key of ['nodeSha256', 'browserInventorySha256']) check(key, (value) => value[key], sha256);
  for (const name of ['chromium', 'webkit', 'webkitWrapper', 'webkitDispatch']) {
    check('executables.' + name, (value) => value.executables?.[name], sha256);
  }
  check('dependencies.packages', (_, index) => dependencies[index]?.packages, Array.isArray);
  check('dependencies.audit', (_, index) => dependencies[index]?.audit, (value) => typeof value === 'string');
  for (const key of configKeys) {
    check('config.' + key, (value) => value.config?.[key], (value) => value === null || value === '' || text(value));
  }
  if (scope === 'LOCAL_CONTROL') {
    check('release', (value) => value.release);
  } else {
    checks['source.formalCi'] = validatedCiSource(inputs[1]) ? 'MATCH' : 'UNKNOWN';
    for (const key of ['image', 'imageVersion', 'agent', 'provisioner']) {
      check('runner.' + key, (value) => value.runner?.[key]);
    }
  }
  if (scope === 'FORMAL_CI' || inputs.some((value) => Object.hasOwn(value, 'runtime'))) {
    for (const engine of ['chromium', 'webkit']) {
      check('runtime.' + engine, (value) => validatedRuntime(value.runtime?.[engine], engine, value), (value) => value !== null);
    }
  }
  const results = Object.values(checks);
  const identity = results.includes('MISMATCH') ? 'MISMATCH' : results.includes('UNKNOWN') ? 'UNKNOWN' : 'MATCH';
  const dependencyStates = dependencies.map((value) => value?.state ?? 'UNKNOWN');
  const equivalence = identity === 'MISMATCH' ? 'FAIL' :
    identity === 'MATCH' && dependencyStates.every((state) => state === 'COMPLETE') ? 'PASS' :
    results.includes('MATCH') || dependencyStates.includes('INCOMPLETE') ? 'PARTIAL' : 'UNKNOWN';
  return {scope, identity, equivalence, dependencyStates, checks};
}

module.exports = {compareFingerprints, configKeys, dependencyState, expected};
