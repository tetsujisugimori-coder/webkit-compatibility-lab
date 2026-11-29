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
