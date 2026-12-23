// A deliberate fault remains a raw FAIL. Only the diagnostic contract can PASS.
export const CASES = Object.freeze(['A-to-B','B-to-A-separate-task']);
export const MODES = Object.freeze(['normal','network-stop']);
export const REPEATS=3;
export function expectations(name){
  if(name===CASES[0])return {initial:'A',target:'B',oracleCase:'web-lock-ignored-by-old-tab'};
  if(name===CASES[1])return {initial:'B',target:'A',oracleCase:'unobserved-notification-aba'};
  throw new Error('case');
}
export function verdict(row){
  const e=expectations(row.name), raw=row.immediate;
  if(row.error || !row.preWarm || row.preWarm.writer!==e.initial || row.preWarm.receiver!==e.initial ||
    row.writer?.before!==e.initial || row.writer?.after!==e.target || row.writer?.requested!==e.target ||
    !raw || raw.expected!==e.target || raw.actual!==row.receiver?.actual ||
    raw.status !== (raw.actual===e.target?'PASS':'FAIL') ||
    !row.late?.complete || row.late.samples.length!==5 ||
    !row.late.samples.slice(-2).every(s=>s.receiver===e.target && s.writer===e.target) ||
    row.HOLD!==true || row.executionAllowed!==false) return 'UNKNOWN';
  if(row.mode==='normal')return raw.status==='PASS'?'NORMAL_MATCH':'NORMAL_RAW_FAIL';
  const g=row.guard;
  if(!g?.ready || g.releaseReason!=='controller' || !g.resumeSent ||
    !Object.keys(g.statesAtReady??{}).length || !Object.values(g.statesAtReady).every(s=>s==='T') ||
    !g.statesAfterResume || Object.values(g.statesAfterResume).some(s=>s==='T') ||
    !(row.stopObserved?.epochMs*1e6 >= Number(g.readyClock.epochNs)-1e6) ||
    !(row.releaseRequested?.epochMs*1e6 <= Number(g.signals?.at(-1)?.epochNs)+1e6) ||
    !(row.stopObserved?.monoMs<=row.writerStart?.monoMs && row.writerStart?.monoMs<=row.receiverReturn?.monoMs && row.receiverReturn?.monoMs<=row.releaseRequested?.monoMs) ||
    row.frozenThreads?.length===0 || !row.frozenThreads?.every(s=>s==='T')) return 'UNKNOWN';
  if(raw.actual===e.initial && raw.status==='FAIL')return 'CONTROLLED_STALE_THEN_MATCH';
  if(raw.status==='PASS')return 'CONTROLLED_NOT_STALE';
  return 'UNKNOWN';
}
