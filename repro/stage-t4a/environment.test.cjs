'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {dependencyState, verifyRuntime} = require('./environment.cjs');

test('dependency state detects a configuration change at the same package version', () => {
  const inventory = 'dbus\t1\tinstall ok installed\nlibegl1:amd64\t2\thold ok installed\n';
  const ready = dependencyState(inventory, '');
  const incomplete = dependencyState(inventory.replace('install ok installed', 'install ok unpacked'), '');
  assert.equal(ready.state, 'COMPLETE');
  assert.equal(incomplete.state, 'INCOMPLETE');
  assert.deepEqual(incomplete.incomplete, [{name: 'dbus', version: '1', status: 'install ok unpacked'}]);
});

test('audit can report incomplete configuration when inventory states look settled', () => {
  const inventory = 'dbus\t1\tinstall ok installed\nold-package\t2\tdeinstall ok config-files\n';
  const audit = 'dpkg reports an inconsistent control file\n';
  assert.equal(dependencyState(inventory, '').state, 'COMPLETE');
  assert.deepEqual(dependencyState(inventory, audit), {...dependencyState(inventory, ''), state: 'INCOMPLETE', audit});
});

test('legacy package rows and duplicate package records are rejected', () => {
  assert.throws(() => dependencyState('dbus\t1\n', ''), /invalid dpkg inventory/);
  assert.throws(() => dependencyState('dbus\t1\tinstall ok installed\n'.repeat(2), ''), /duplicate/);
});

test('runtime equality checks depend on the approved ELF bytes and Build ID', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 't4a-runtime-lock-'));
  t.after(() => fs.rmSync(folder, {recursive: true, force: true}));
  const filename = path.join(folder, 'reference.json');
  const reference = {
    schema: 1,
    engine: 'chromium',
    executables: [{path: '/browser', sha256: 'a', buildId: 'b'}],
    files: [{path: '/dep', bytes: 1, sha256: 'c'}],
  };
  fs.writeFileSync(filename, JSON.stringify(reference), {flag: 'wx'});
  assert.match(verifyRuntime({reference}, filename), /^[\da-f]{64}$/);
  for (const [key, field] of [['executables', 'buildId'], ['files', 'sha256']]) {
    const changed = structuredClone(reference);
    changed[key][0][field] = 'changed';
    assert.throws(() => verifyRuntime({reference: changed}, filename), /T4A_RUNTIME_REFERENCE mismatch/);
  }
  assert.throws(() => verifyRuntime({reference}, 'relative.json'), /absolute T4A_RUNTIME_REFERENCE/);
});
