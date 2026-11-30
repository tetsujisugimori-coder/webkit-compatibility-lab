"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {classify}=require("./verdict.cjs");
function cases(classify, equal) {
  const spec={generation:2,target:"B",mode:"hash",initialDocument:"d1",start:0,deadline:100};
  const field=(generation=2,target="B",ok=true)=>({generation,target,ok});
  const snap=(seq,t,patch={})=>({kind:"snapshot",seq,t,document:"d1",url:field(),selection:field(),details:field(),visible:field(),...patch});
  const end=(seq,t=100,complete=true)=>({kind:"end",seq,t,complete});
  const tests=[
    ["immediate",[snap(1,0)],"PASS"],
    ["url-first",[snap(1,1,{details:field(1,"A",false),visible:field(1,"A",false)}),snap(2,15)],"PASS"],
    ["url-only",[snap(1,1,{selection:field(1,"A"),details:field(1,"A"),visible:field(1,"A")}),end(2)],"TIMEOUT"],
    ["wrong-target",[snap(1,1,{details:field(2,"A")}),end(2)],"TIMEOUT"],
    ["suppressed",[snap(1,1,{details:field(2,"B",false),visible:field(2,"B",false)}),end(2)],"TIMEOUT"],
    ["stale-generation",[snap(1,1,{details:field(1,"B")}),end(2)],"TIMEOUT"],
    ["competing-transition",[snap(1,1,{url:field(3,"C")}),snap(2,2,{selection:field(3,"C")}),end(3)],"TIMEOUT"],
    ["competing-then-old-ready",[snap(1,1,{url:field(3,"C")}),snap(2,2),end(3)],"TIMEOUT"],
    ["new-transition-event-then-old-ready",[{kind:"event",name:"transition-start",generation:3,seq:1,t:1},snap(2,2),end(3)],"TIMEOUT"],
    ["exact-deadline",[snap(1,100)],"PASS"],
    ["after-deadline",[snap(1,101)],"UNKNOWN"],
    ["missing-field",[snap(1,1,{visible:null}),end(2)],"UNKNOWN"],
    ["gap-before-ready",[{kind:"gap",seq:1,t:1},snap(2,2),end(3)],"UNKNOWN"],
    ["crash",[{kind:"crash",seq:1,t:5}],"ABNORMAL_STOP"],
    ["interrupted",[snap(1,1,{details:field(2,"B",false)})],"UNKNOWN"],
    ["bad-order",[snap(1,5,{details:field(2,"B",false)}),snap(2,4)],"UNKNOWN"],
    ["missing-sequence",[snap(2,1)],"UNKNOWN"],
    ["old-document",[snap(1,1),end(2)],"TIMEOUT",{mode:"document"}],
    ["new-document",[snap(1,1,{document:"d2",domContentLoaded:true,load:true})],"PASS",{mode:"document"}],
    ["new-document-not-loaded",[snap(1,1,{document:"d2",domContentLoaded:true,load:false}),end(2)],"TIMEOUT",{mode:"document"}],
    ["early-end",[end(1,99)],"UNKNOWN"],
    ["incomplete-end",[end(1,100,false)],"UNKNOWN"],
    ["unexpected-document",[snap(1,1,{document:"d2"}),end(2)],"TIMEOUT"]
  ];
  for (const [name,trace,want,patch] of tests) equal(classify({...spec,...patch},trace).status,want,name);
  return tests.length;
}
test("S1 synthetic verdict cases",()=>{assert.equal(cases(classify,(a,b,n)=>assert.equal(a,b,n)),23);});

// Inputs and expectations from the independent review of the initial candidate.
const hash = { generation: 2, target: "B", mode: "hash", initialDocument: "d1", start: 0, deadline: 100 };
const documentMode = { ...hash, mode: "document" };
const observation = (generation = 2) => ({ generation, target: "B", ok: true });
const snapshot = (seq, t, patch = {}) => ({
  kind: "snapshot", seq, t, document: "d1",
  url: observation(), selection: observation(), details: observation(), visible: observation(), ...patch,
});
const fresh = (seq, t, patch = {}) => snapshot(seq, t, {
  document: "d2", domContentLoaded: true, load: true, ...patch,
});
const end = (seq) => ({ kind: "end", seq, t: 100, complete: true });
const independentCases = [
  ["valid-hash-at-start", hash, [snapshot(1, 0)], "PASS"],
  ["valid-fresh-document-at-deadline", documentMode, [fresh(1, 100)], "PASS"],
  ["fresh-document-observed-not-loaded", documentMode,
    [fresh(1, 10, { load: false }), end(2)], "TIMEOUT"],
  ["fresh-document-loading-then-ready", documentMode,
    [fresh(1, 10, { load: false }), fresh(2, 20)], "PASS"],
  ["document-lifecycle-missing-then-ready", documentMode,
    [snapshot(1, 10, { document: "d2" }), fresh(2, 20)], "UNKNOWN"],
  ["document-lifecycle-missing-at-deadline", documentMode,
    [snapshot(1, 10, { document: "d2", domContentLoaded: true }), end(2)], "UNKNOWN"],
  ["contradictory-lifecycle-then-ready", documentMode,
    [fresh(1, 10, { domContentLoaded: false }), fresh(2, 20)], "UNKNOWN"],
  ["malformed-transition-start-then-ready", hash,
    [{ kind: "event", name: "transition-start", seq: 1, t: 1, generation: "3" }, snapshot(2, 2)], "UNKNOWN"],
  ["well-formed-supersession-then-old-ready", hash,
    [{ kind: "event", name: "transition-start", seq: 1, t: 1, generation: 3 }, snapshot(2, 2), end(3)], "TIMEOUT"],
  ["only-end-with-no-screen-sample", hash, [end(1)], "UNKNOWN"],
  ["valid-terminal-separates-later-records", hash, [snapshot(1, 1), { kind: "crash", seq: 2, t: 2 }], "PASS"],
  ["missing-contract", null, [], "UNKNOWN"],
  ["undefined-contract", undefined, [], "UNKNOWN"],
];

test("S1 independent review regression cases", async t => {
  assert.equal(independentCases.length, 13);
  for (const [name, contract, trace, expected] of independentCases) {
    await t.test(name, () => assert.equal(classify(contract, trace).status, expected));
  }
});

const combinedCases = [
  ["missing lifecycle, malformed transition and later complete ready", documentMode, [
    snapshot(1, 5, { document: "d2" }),
    { kind: "event", name: "transition-start", seq: 2, t: 6, generation: null },
    fresh(3, 100), end(4),
  ], "UNKNOWN"],
  ["contradictory lifecycle and deadline without a usable snapshot", documentMode, [
    fresh(1, 5, { domContentLoaded: false }),
    { kind: "gap", seq: 2, t: 6 },
    end(3),
  ], "UNKNOWN"],
  ["deadline after auxiliary events only", hash, [
    { kind: "event", name: "hashchange", seq: 1, t: 80 },
    { kind: "event", name: "render-opportunity", seq: 2, t: 95 },
    end(3),
  ], "UNKNOWN"],
  ["negative transition and missing field followed by ready state", hash, [
    { kind: "event", name: "transition-start", seq: 1, t: 1, generation: -1 },
    snapshot(2, 3, { visible: null }),
    snapshot(3, 80),
  ], "UNKNOWN"],
  ["valid supersession followed by missing lifecycle and deadline", documentMode, [
    { kind: "event", name: "transition-start", seq: 1, t: 1, generation: 3 },
    fresh(2, 15, { load: undefined }), fresh(3, 80), end(4),
  ], "UNKNOWN"],
  ["lifecycle regresses in one document before later ready", documentMode, [
    fresh(1, 5, { load: false }),
    fresh(2, 15, { domContentLoaded: false, load: false }),
    fresh(3, 21), end(4),
  ], "UNKNOWN"],
  ["observed crash after invalid lifecycle and a named gap", documentMode, [
    fresh(1, 5, { load: "true" }),
    { kind: "gap", seq: 2, t: 6 },
    { kind: "crash", seq: 3, t: 9 },
  ], "ABNORMAL_STOP"],
  ["ready event order contradicts a preceding gap", hash, [
    { kind: "gap", seq: 1, t: 5 }, snapshot(2, 4), end(3),
  ], "UNKNOWN"],
  ["initial document and new document with monotonic lifecycle", documentMode, [
    snapshot(1, 1), fresh(2, 5, { domContentLoaded: false, load: false }),
    fresh(3, 15, { load: false }), fresh(4, 100),
  ], "PASS"],
  ["hash snapshot fields may start in generation zero", hash, [
    snapshot(1, 2, { details: observation(0), visible: observation(0) }),
    end(2),
  ], "TIMEOUT"],
];

test("S1 interacting observation controls", async t => {
  for (const [name, contract, trace, expected] of combinedCases) {
    await t.test(name, () => assert.equal(classify(contract, trace).status, expected));
  }
});

const lifecycleEvent = (seq, t, name, document = "d2") => ({
  kind: "event", seq, t, name, document,
});
const transition = (seq, t, generation, target) => ({
  kind: "event", seq, t, name: "transition-start", generation, target,
});

const reviewFollowupCases = [
  ["DOMContentLoaded record contradicts a later snapshot in that document", documentMode, [
    lifecycleEvent(1, 6, "DOMContentLoaded"),
    fresh(2, 12, { domContentLoaded: false, load: false }), fresh(3, 19),
  ], "UNKNOWN"],
  ["load record contradicts a later snapshot before the deadline", documentMode, [
    lifecycleEvent(1, 5, "load"), fresh(2, 15, { load: false }), end(3),
  ], "UNKNOWN"],
  ["reversed explicit lifecycle events", documentMode, [
    lifecycleEvent(1, 5, "load"), lifecycleEvent(2, 10, "DOMContentLoaded"), fresh(3, 20),
  ], "UNKNOWN"],
  ["lifecycle event has no document provenance", documentMode, [
    { kind: "event", name: "load", seq: 1, t: 5 }, fresh(2, 10),
  ], "UNKNOWN"],
  ["old lifecycle evidence does not taint a new document", documentMode, [
    lifecycleEvent(1, 5, "load", "d1"), fresh(2, 10, { domContentLoaded: false, load: false }),
    lifecycleEvent(3, 20, "DOMContentLoaded"), lifecycleEvent(4, 30, "load"), fresh(5, 40),
  ], "PASS"],
  ["a seeded lifecycle snapshot preserves readiness through an explicit DOMContentLoaded record", documentMode, [
    fresh(1, 5, { visible: { ...observation(), ok: false } }),
    lifecycleEvent(2, 10, "DOMContentLoaded"), fresh(3, 20),
  ], "PASS"],
  ["same generation names different targets before a ready snapshot", hash, [
    transition(1, 5, 2, "A"), transition(2, 6, 2, "B"), snapshot(3, 15), end(4),
  ], "UNKNOWN"],
  ["different targets on different generations and the expected target ready", hash, [
    transition(1, 5, 1, "A"), transition(2, 6, 2, "B"), snapshot(3, 15),
  ], "PASS"],
];

test("S1 independent re-review sequence controls", async t => {
  assert.equal(reviewFollowupCases.length, 8);
  for (const [name, contract, trace, expected] of reviewFollowupCases) {
    await t.test(name, () => assert.equal(classify(contract, trace).status, expected));
  }
});
