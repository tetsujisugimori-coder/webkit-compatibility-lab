'use strict';
const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {EventEmitter} = require('node:events');
const {mkdtemp, readFile, symlink, writeFile} = require('node:fs/promises');
const {join} = require('node:path');
const test = require('node:test');
const {observeBlankPage} = require('./browser-adapter.cjs');
const {verifyElf} = require('./elf-identity.cjs');
const {monitorChild} = require('./process-monitor.cjs');
const {runSuite} = require('./coordinator.cjs');
const {validateEvidenceRecords} = require('./evidence.cjs');

class BlankPage extends EventEmitter {
  url() { return 'about:blank'; }
  isClosed() { return false; }
  async setContent(html) { this.html = html; }
  locator(selector) {
    assert.equal(selector, '#stage4b-marker');
    return {textContent: async () => this.html.match(/<p id="stage4b-marker">([^<]+)<\/p>/)[1]};
  }
}

test('browser contract reads one fixed marker on a blank page', async () => {
  const page = new BlankPage();
  const result = await observeBlankPage(page);
  assert.equal(result.status, 'COMPLETE');
  assert.equal(result.stop, 'MARKER_READ');
  assert.equal(result.marker, 'stage4b-browser-check');
  assert.deepEqual(result.events.map(x => x.kind), ['DOM_CONTENT_LOADED']);
  assert.equal(page.listenerCount('crash'), 0);
  page.url = () => 'about:other';
  page.setContent = () => assert.fail('non-blank page must never be used');
  assert.equal((await observeBlankPage(page)).stop, 'BLANK_PAGE_REQUIRED');
});

test('browser contract distinguishes deadline, page notification and API error', async () => {
  const page = new BlankPage();
  page.setContent = async () => new Promise(() => {});
  const timed = await observeBlankPage(page, 25);
  assert.deepEqual(timed, {status:'INCOMPLETE', stop:'OBSERVATION_DEADLINE', marker:null, events:[]});
  assert.equal(page.listenerCount('close'), 0);
  page.setContent = async () => { page.emit('crash'); throw new Error('page gone'); };
  const crashed = await observeBlankPage(page);
  assert.equal(crashed.stop, 'PAGE_CRASH_NOTIFICATION');
  assert.equal(crashed.events[0].kind, 'PAGE_CRASH_NOTIFICATION');
  page.setContent = async () => { page.emit('close'); };
  assert.equal((await observeBlankPage(page)).stop, 'PAGE_CLOSED');
  page.setContent = async () => { throw new Error('controller unavailable'); };
  assert.equal((await observeBlankPage(page)).stop, 'PAGE_OPERATION_ERROR');
});

test('ELF preflight requires both SHA-256 and one matching GNU Build ID', async () => {
  const root = await mkdtemp(join(process.env.TEST_SCRATCH, 'elf-'));
  const source = join(root, 'main.c'), binary = join(root, 'elf');
  await writeFile(source, 'int main(void) { return 0; }\n');
  const buildId = 'a1b2c3d4e5f67890';
  const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
  execFileSync('cc', [source, '-Wl,--build-id=0x' + buildId, '-o', binary]);
  const expected = {sha256:await sha256(binary), buildId};
  assert.deepEqual(await verifyElf(binary, expected), {status:'MATCH', ...expected});
  assert.equal((await verifyElf(binary, {...expected, sha256:'0'.repeat(64)})).reason, 'SHA256_MISMATCH');
  assert.equal((await verifyElf(binary, {...expected, buildId:'00'})).reason, 'BUILD_ID_MISMATCH');
  assert.equal((await verifyElf(source, expected)).reason, 'INVALID_ELF_INPUT');
  const link = join(root, 'link');
  await symlink(binary, link);
  assert.notEqual((await verifyElf(link, expected)).status, 'MATCH');
  const noNote = join(root, 'elf-without-build-id');
  execFileSync('cc', [source, '-Wl,--build-id=none', '-o', noNote]);
  assert.equal((await verifyElf(noNote, {...expected, sha256:await sha256(noNote)})).reason,
    'MISSING_OR_AMBIGUOUS_BUILD_ID');
});

test('process monitor captures actual PID, exit code, close and byte streams', async () => {
  const child = spawn(process.execPath, ['-e',
    'process.stdout.write(Buffer.from([0, 255])); process.stderr.write("notice"); process.exitCode = 7;']);
  const report = await monitorChild(child);
  assert.equal(report.pid, child.pid);
  assert.ok(report.pid > 0);
  assert.equal(report.spawnObserved, true);
  assert.equal(report.exit.code, 7);
  assert.equal(report.exit.signal, null);
  assert.equal(report.close.code, 7);
  assert.ok(report.exit.elapsedMs <= report.close.elapsedMs);
  assert.equal(report.stop, 'STDIO_CLOSED');
  assert.deepEqual(Buffer.from(report.stdout, 'base64'), Buffer.from([0, 255]));
  assert.equal(Buffer.from(report.stderr, 'base64').toString(), 'notice');
  assert.throws(() => monitorChild(child), /before exit/);
});

test('process monitor preserves a deadline without claiming exit and records observed exit signals separately', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const exit = new Promise(resolve => child.once('exit', resolve));
  try {
    const result = await monitorChild(child, 30);
    assert.equal(result.stop, 'OBSERVATION_DEADLINE');
    assert.equal(result.exit, null);
    assert.equal(result.close, null);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
  const signaled = spawn(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")']);
  const result = await monitorChild(signaled);
  assert.equal(result.exit.code, null);
  assert.equal(result.exit.signal, 'SIGTERM');
  assert.equal(result.close.signal, 'SIGTERM');
});

test('process monitor separates spawn refusal from exit and limits captured streams', async () => {
  const child = spawn(join(process.env.TEST_SCRATCH, 'no-such-executable'), []);
  const refused = await monitorChild(child);
  assert.equal(refused.spawnObserved, false);
  assert.equal(refused.pid, null);
  assert.equal(refused.exit, null);
  assert.equal(refused.error.code, 'ENOENT');
  const noisy = spawn(process.execPath, ['-e', 'process.stdout.write(Buffer.alloc(70000, 1))']);
  const report = await monitorChild(noisy);
  assert.equal(report.streamsTruncated, true);
  assert.deepEqual(Buffer.from(report.stdout, 'base64'), Buffer.alloc(65536, 1));
});

test('raw record audit rejects contradictory evidence even when reported verdict remains PASS', async () => {
  const trusted = {head:'a'.repeat(40), tree:'b'.repeat(40), parent:'c'.repeat(40), eventSha:'d'.repeat(40),
    run:'100', attempt:'1', event:'pull_request'};
  const report = await runSuite();
  Object.assign(report, {checkout:trusted, syntheticFixtureVerdict:'PASS', syntheticFixtureFailures:[]});
  const titles = [
    'complete, headers-only, quarantined and worker failure are separate',
    'scope and time caps cannot be bypassed via public input',
    'public state distinguishes null, unsupported and read error',
    'browser contract reads one fixed marker on a blank page',
    'browser contract distinguishes deadline, page notification and API error',
    'ELF preflight requires both SHA-256 and one matching GNU Build ID',
    'process monitor captures actual PID, exit code, close and byte streams',
    'process monitor preserves a deadline without claiming exit and records observed exit signals separately',
    'process monitor separates spawn refusal from exit and limits captured streams',
    'raw record audit rejects contradictory evidence even when reported verdict remains PASS',
    ...Array.from({length:20}, (_, index) => 'other test ' + (index + 1)),
  ];
  const raw = {
    'commit-tree-parent.txt': [trusted.head, trusted.tree, trusted.parent, ''].join('\n'),
    'ci-run.txt': [trusted.run, trusted.attempt, trusted.event, trusted.eventSha, ''].join('\n'),
    'checkout.json': JSON.stringify(trusted), 'report.json': JSON.stringify(report),
    'test.stdout': 'TAP version 13\n' +
      titles.map((title, index) => 'ok ' + (index + 1) + ' - ' + title + '\n').join('') +
      '1..30\n# tests 30\n# suites 0\n# pass 30\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 120\n',
    'test.stderr': '', 'test.exit': '0\n', 'entry.stdout': '', 'entry.stderr': '', 'entry.exit':'0\n',
  };
  const validate = changes => validateEvidenceRecords(name => ({...raw, ...changes})[name], trusted);
  assert.deepEqual(validate({}), []);
  assert.deepEqual(validate({'commit-tree-parent.txt':raw['commit-tree-parent.txt'].replace(trusted.parent,
    'e'.repeat(40))}), ['GIT_IDENTITY_MISMATCH']);
  assert.deepEqual(validate({'ci-run.txt':raw['ci-run.txt'].replace('100','200')}), ['CI_RUN_IDENTITY_MISMATCH']);
  assert.deepEqual(validate({'checkout.json':JSON.stringify({...trusted, attempt:'2'})}), ['CHECKOUT_IDENTITY_MISMATCH']);
  assert.deepEqual(validate({'test.stdout':raw['test.stdout'].replace('ok 1', 'not ok 1')}), ['TEST_LOG_OR_EXIT_MISMATCH']);
  assert.deepEqual(validate({'test.stdout':raw['test.stdout'].replace('1..30', 'Bail out! aborted\n1..30')}),
    ['TEST_LOG_OR_EXIT_MISMATCH']);
  assert.deepEqual(validate({'test.stdout':raw['test.stdout'].replace(titles[3], 'unrelated test')}),
    ['TEST_LOG_OR_EXIT_MISMATCH']);
  assert.deepEqual(validate({'test.stdout':raw['test.stdout'].replace(titles.at(-1), titles.at(-2))}),
    ['TEST_LOG_OR_EXIT_MISMATCH']);
  assert.deepEqual(validate({'test.stdout':raw['test.stdout'].replace('ok 30 - other test 20\n', '')
    .replaceAll('30', '29')}), ['TEST_LOG_OR_EXIT_MISMATCH']);
  assert.deepEqual(validate({'entry.stderr':'unexpected output'}), ['ENTRY_LOG_OR_EXIT_MISMATCH']);
  const wrong = structuredClone(report);
  wrong.cases[0].receipts[3].payload.status = 201;
  assert.deepEqual(validate({'report.json': JSON.stringify(wrong)}), ['REPORT_CASE_CONTENT_MISMATCH']);
  const early = structuredClone(report);
  const deadline = early.cases.find(row => row.variant === 'deadline');
  deadline.observationEndMs = deadline.observationBudgetMs - 1;
  assert.deepEqual(validate({'report.json': JSON.stringify(early)}), ['REPORT_CASE_CONTENT_MISMATCH']);
  deadline.observationEndMs = -1;
  assert.deepEqual(validate({'report.json': JSON.stringify(early)}), ['REPORT_CASE_CONTENT_MISMATCH']);
  const late = structuredClone(report);
  for (const receipt of late.cases[0].receipts) receipt.receivedMs += late.cases[0].observationBudgetMs;
  assert.deepEqual(validate({'report.json': JSON.stringify(late)}), ['REPORT_CASE_CONTENT_MISMATCH']);
});
