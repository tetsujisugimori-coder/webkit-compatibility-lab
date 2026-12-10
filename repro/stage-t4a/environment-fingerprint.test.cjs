'use strict';

const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const test = require('node:test');
const {localFingerprintHash} = require('./environment.cjs');
const {compareFingerprints, configKeys, dependencyState, expected} = require('./environment-fingerprint.cjs');

const full = {
  schema: 3, scope: 'LOCAL_CONTROL', formalCiEquivalence: 'UNKNOWN', expected,
  release: 'ID=ubuntu\nVERSION_ID=24.04\nVERSION="24.04.5 LTS (Noble Numbat)"\n',
  userspace: {id: 'ubuntu', versionId: '24.04', version: '24.04.5', architecture: 'amd64'},
  kernel: {type: 'Linux', release: '6.18.64', version: 'synthetic', arch: 'x64'},
  tools: {node: 'v24.22.3', npm: '11.19.1', playwright: '1.58.2'},
  browsers: {chromium: {version: '145.0.7632.6', revision: '1208'}, webkit: {version: '26.0', revision: '2248'}},
  nodeSha256: '1'.repeat(64),
  browserInventorySha256: '2'.repeat(64),
  executables: {chromium: '3'.repeat(64), webkit: '4'.repeat(64), webkitWrapper: '5'.repeat(64), webkitDispatch: '8'.repeat(64)},
  dependencies: dependencyState('dbus\t1\tinstall ok installed\nlibegl1\t2\thold ok installed\n', ''),
  config: Object.fromEntries(configKeys.map((key) => [key, key === 'PLAYWRIGHT_BROWSERS_PATH' ? '/cache' : null])),
  runner: {image: 'ubuntu-24.04', imageVersion: '20261122.23.1', agent: '2.338.2', provisioner: '20261111.635'},
};

for (const engine of ['chromium', 'webkit']) {
  full.runtime ??= {};
  const executables = [
    {path: '/browser', sha256: full.executables[engine], buildId: 'ab'},
    {path: '/node', sha256: full.nodeSha256, buildId: 'cd'},
  ];
  full.runtime[engine] = {schema: 1, scope: 'SAMPLED_FILE_BACKED_EXECUTABLE_ELF', engine, executables,
    files: [...executables.map(({path, sha256}) => ({path, bytes: 5, sha256})),
      {path: '/lib', bytes: 3, sha256: '6'.repeat(64)}]};
}

const incomplete = dependencyState('dbus\t1\tinstall ok unpacked\nlibegl1\t2\thold ok installed\n', '');
const cases = [
  ['01 all evidence agrees', () => {}, 'PASS', 'MATCH'],
  ['02 Ubuntu point release differs', (a) => { a.userspace.version = '24.04.3'; }, 'FAIL', 'MISMATCH', 'userspace.version'],
  ['03 Node version differs', (a) => { a.tools.node = 'v24.22.2'; }, 'FAIL', 'MISMATCH', 'tools.node'],
  ['04 Playwright version differs', (a) => { a.tools.playwright = '1.57.0'; }, 'FAIL', 'MISMATCH', 'tools.playwright'],
  ['05 WebKit revision differs', (a) => { a.browsers.webkit.revision = '2227'; }, 'FAIL', 'MISMATCH', 'browsers.webkit.revision'],
  ['06 package version differs', (a) => { a.dependencies.packages[0].version = '2'; }, 'FAIL', 'MISMATCH', 'dependencies.packages'],
  ['07 same version with different configuration', (a) => { a.dependencies = incomplete; }, 'FAIL', 'MISMATCH', 'dependencies.packages'],
  ['08 both snapshots contain unfinished configuration', (a, b) => { a.dependencies = b.dependencies = incomplete; }, 'PARTIAL', 'MATCH'],
  ['09 required information absent on both sides', (a, b) => { delete a.tools.npm; delete b.tools.npm; }, 'PARTIAL', 'UNKNOWN', 'tools.npm'],
  ['10 package evidence unavailable', (a, b) => { a.dependencies = b.dependencies = null; }, 'PARTIAL', 'UNKNOWN', 'dependencies.audit'],
  ['11 same userspace with different kernel', (a) => { a.kernel.release = '6.8.0'; }, 'FAIL', 'MISMATCH', 'kernel.release'],
  ['12 loaded file hash differs', (a) => { a.runtime.webkit.files[2].sha256 = '7'.repeat(64); }, 'FAIL', 'MISMATCH', 'runtime.webkit'],
  ['13 formal CI information insufficient', (_, b) => { delete b.runner; delete b.runtime; }, 'PARTIAL', 'UNKNOWN', 'runner.imageVersion'],
  ['14 audit summary conflicts with package evidence', (a) => { a.dependencies.state = 'INCOMPLETE'; }, 'PARTIAL', 'UNKNOWN', 'dependencies.packages'],
  ['15 missing runtime executable backing', (a, b) => { a.runtime.chromium.files = b.runtime.chromium.files = [full.runtime.chromium.files[2]]; },
    'PARTIAL', 'UNKNOWN', 'runtime.chromium'],
  ['16 explicitly unobserved fields', (a, b) => { a.runner.provisioner = b.runner.provisioner = 'UNKNOWN'; },
    'PARTIAL', 'UNKNOWN', 'runner.provisioner'],
  ['17 on-disk executable hash differs', (a) => { a.executables.webkit = '7'.repeat(64); }, 'FAIL', 'MISMATCH', 'executables.webkit'],
  ['18 no comparison data at all', (a, b) => { a.schema = b.schema = 2; }, 'UNKNOWN', 'UNKNOWN'],
  ['19 local data offered as formal CI evidence', (_, b) => { b.scope = 'LOCAL_CONTROL'; }, 'PARTIAL', 'UNKNOWN', 'source.formalCi'],
  ['20 formal reference lacks the run and job provenance', (_, b) => { delete b.source.jobId; }, 'PARTIAL', 'UNKNOWN', 'source.formalCi'],
  ['21 same invalid npm version on both sides', (a, b) => { a.tools.npm = b.tools.npm = 'unavailable'; }, 'PARTIAL', 'UNKNOWN', 'tools.npm'],
  ['22 same invalid WebKit revision on both sides', (a, b) => { a.browsers.webkit.revision = b.browsers.webkit.revision = 'not-a-revision'; },
    'PARTIAL', 'UNKNOWN', 'browsers.webkit.revision'],
];

for (const [name, change, equivalence, identity, field] of cases) {
  test(name, () => {
    const current = structuredClone(full);
    const reference = structuredClone(full);
    reference.scope = 'FORMAL_CI_REFERENCE';
    reference.source = {repository: 'example/synthetic-ci', runId: '1', jobId: '2'};
    change(current, reference);
    const result = compareFingerprints(current, reference, {scope: 'FORMAL_CI'});
    assert.equal(result.equivalence, equivalence);
    assert.equal(result.identity, identity);
    if (field) assert.equal(result.checks[field], identity);
  });
}

test('empty audit evidence is valid, missing audit evidence is unknown', () => {
  assert.throws(() => dependencyState('dbus\t1\tinstall ok installed\n', null), /unavailable/);
  const malformed = structuredClone(full);
  malformed.dependencies.incomplete = [null];
  assert.equal(compareFingerprints(malformed, full).checks['dependencies.audit'], 'UNKNOWN');
  assert.equal(compareFingerprints(full, full).checks['dependencies.audit'], 'MATCH');
});

test('unavailable audit retains package comparison and cannot certify completeness', () => {
  const partial = {...full, dependencies: {...full.dependencies, state: 'UNKNOWN', audit: null}};
  const comparison = compareFingerprints(partial, partial);
  assert.equal(comparison.equivalence, 'PARTIAL');
  assert.equal(comparison.checks['dependencies.packages'], 'MATCH');
  assert.equal(comparison.checks['dependencies.audit'], 'UNKNOWN');
});

test('local approval can pin an explicitly incomplete snapshot without equivalence PASS', () => {
  const current = {...full, dependencies: incomplete};
  assert.equal(compareFingerprints(current, current).equivalence, 'PARTIAL');
  assert.match(localFingerprintHash(current, current), /^[a-f0-9]{64}$/);
  const missing = {...current, tools: {...full.tools, npm: null}};
  assert.throws(() => localFingerprintHash(missing, missing), /incomplete: tools.npm/);
  assert.throws(() => localFingerprintHash(current, full), /mismatch/);
});

test('local comparisons honor attached runtime evidence and preflight stays scoped to prelaunch', () => {
  const changed = structuredClone(full);
  changed.runtime.chromium.files[2].sha256 = '7'.repeat(64);
  assert.equal(compareFingerprints(changed, full).checks['runtime.chromium'], 'MISMATCH');
  assert.equal(compareFingerprints(changed, full).equivalence, 'FAIL');
  assert.equal(localFingerprintHash(changed, full), localFingerprintHash(full, full));
});

test('legacy approved input pins the original local fields and cannot certify CI equivalence', () => {
  const {scope, formalCiEquivalence, expected, release, kernel, nodeSha256, dependencies, browserInventorySha256, config} = full;
  const legacy = {schema: 2, scope, formalCiEquivalence, expected, release, kernel, nodeSha256, dependencies, browserInventorySha256, config};
  assert.equal(localFingerprintHash(full, legacy), createHash('sha256').update(JSON.stringify(legacy)).digest('hex'));
  assert.throws(() => localFingerprintHash(full, {...legacy, nodeSha256: '0'.repeat(64)}), /mismatch/);
  assert.notEqual(compareFingerprints(full, legacy, {scope: 'FORMAL_CI'}).equivalence, 'PASS');
});
