'use strict';
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {constants} = require('node:fs');
const {lstat, open} = require('node:fs/promises');
const {isAbsolute} = require('node:path');

const SHA256 = /^[0-9a-f]{64}$/;
const BUILD_ID = /^(?:[0-9a-f]{2}){1,128}$/;
const MAX_BYTES = 512n * 1024n * 1024n;

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Hash and inspect one open file. Inspection does not execute the input.
async function verifyElf(path, expected) {
  if (process.platform !== 'linux') return {status: 'UNKNOWN', reason: 'LINUX_REQUIRED'};
  if (typeof path !== 'string' || !isAbsolute(path) ||
      typeof expected?.sha256 !== 'string' || !SHA256.test(expected.sha256) ||
      typeof expected?.buildId !== 'string' || !BUILD_ID.test(expected.buildId)) {
    return {status: 'FAIL', reason: 'INVALID_EXPECTED_IDENTITY'};
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({bigint: true});
    if (!before.isFile() || before.size < 4n || before.size > MAX_BYTES)
      return {status: 'FAIL', reason: 'INVALID_ELF_INPUT'};
    const magic = Buffer.alloc(4);
    const {bytesRead} = await handle.read(magic, 0, 4, 0);
    if (bytesRead !== 4 || !magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))
      return {status: 'FAIL', reason: 'INVALID_ELF_INPUT'};
    const hash = createHash('sha256');
    let hashedBytes = 0;
    for await (const chunk of handle.createReadStream({start: 0, end: Number(before.size) - 1, autoClose: false})) {
      hash.update(chunk);
      hashedBytes += chunk.length;
    }
    const sha256 = hash.digest('hex');
    if (hashedBytes !== Number(before.size)) return {status: 'FAIL', reason: 'ELF_CHANGED_DURING_CHECK'};
    if (sha256 !== expected.sha256) return {status: 'FAIL', reason: 'SHA256_MISMATCH', sha256};
    const result = spawnSync('/usr/bin/readelf', ['--wide', '--notes', '/proc/self/fd/3'], {
      stdio: ['ignore', 'pipe', 'pipe', handle.fd], encoding: 'utf8', env: {LC_ALL: 'C'},
      timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    });
    if (result.error || result.status !== 0 || result.stderr.length)
      return {status: 'UNKNOWN', reason: 'READELF_FAILED'};
    const notes = [...result.stdout.matchAll(/^\s*GNU\s+0x[0-9a-f]+\s+NT_GNU_BUILD_ID\b[^\r\n]*?\bBuild ID:\s*([0-9a-f]+)[^\S\r\n]*$/gm)];
    const buildId = notes.length === 1 ? notes[0][1] : null;
    const current = await lstat(path, {bigint: true});
    if (!current.isFile() || !sameFile(before, current) || !sameFile(before, await handle.stat({bigint: true})))
      return {status: 'FAIL', reason: 'ELF_CHANGED_DURING_CHECK'};
    if (!buildId || !BUILD_ID.test(buildId))
      return {status: 'FAIL', reason: 'MISSING_OR_AMBIGUOUS_BUILD_ID', sha256};
    if (buildId !== expected.buildId) return {status: 'FAIL', reason: 'BUILD_ID_MISMATCH', sha256, buildId};
    return {status: 'MATCH', sha256, buildId};
  } catch (error) {
    return {status: 'UNKNOWN', reason: 'ELF_UNREADABLE', code: error?.code ?? null};
  } finally {
    if (handle) await handle.close();
  }
}

module.exports = {verifyElf};
