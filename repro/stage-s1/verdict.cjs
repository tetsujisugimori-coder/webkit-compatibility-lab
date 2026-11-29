"use strict";
function classify(spec, records) {
  const result=(status,reason,seq=null)=>({status,reason,seq});
  const {generation,target,mode,initialDocument,start,deadline}=spec;
  if (!Number.isSafeInteger(generation)||generation<1||typeof target!=="string"||!target||!["hash","document"].includes(mode)||typeof initialDocument!=="string"||!initialDocument||!Number.isFinite(start)||!Number.isFinite(deadline)||deadline<=start||!Array.isArray(records)) return result("UNKNOWN","invalid-contract");
  let previous=start, seq=0, gap=false, superseded=false;
  for (const r of records) {
    if (!r || r.seq!==seq+1 || !Number.isFinite(r.t)||r.t<previous||!["snapshot","event","gap","crash","end"].includes(r.kind)) return result("UNKNOWN","invalid-trace");
    seq=r.seq; previous=r.t;
    if (r.t>deadline) return result("UNKNOWN","late-record-without-deadline");
    if (r.kind==="gap") {gap=true;continue;}
    if (r.kind==="crash") return result("ABNORMAL_STOP","crash",seq);
    if (r.kind==="end") {
      if (gap||r.t!==deadline||r.complete!==true) return result("UNKNOWN","incomplete-observation",seq);
      return result("TIMEOUT","not-ready-by-deadline",seq);
    }
    if (r.kind==="event"&&r.name==="transition-start"&&Number.isSafeInteger(r.generation)&&r.generation>generation) superseded=true;
    if (r.kind!=="snapshot") continue;
    const fields=["url","selection","details","visible"];
    if (typeof r.document!=="string"||!r.document||!fields.every(k=>r[k]&&Number.isSafeInteger(r[k].generation)&&typeof r[k].target==="string"&&typeof r[k].ok==="boolean")) {gap=true;continue;}
    const lifecycle=mode==="hash"?r.document===initialDocument:r.document!==initialDocument&&r.domContentLoaded===true&&r.load===true;
    if (fields.some(k=>r[k].generation>generation)) superseded=true;
    const ready=!superseded&&lifecycle&&fields.every(k=>r[k].generation===generation&&r[k].target===target&&r[k].ok===true);
    if (ready&&!gap) return result("PASS","same-generation-ready",seq);
  }
  return result("UNKNOWN","missing-terminal-observation");
}
module.exports={classify};
