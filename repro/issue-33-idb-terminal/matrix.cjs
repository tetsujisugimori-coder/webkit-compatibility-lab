"use strict";
const {chromium,webkit}=require('playwright');
const {createServer}=require('node:http');
const https=require('node:https');
const {readFileSync,mkdtempSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const out=o=>console.log(JSON.stringify(o));
const zero=process.hrtime.bigint();
const stamp=()=>Math.round(Number(process.hrtime.bigint()-zero)/1e3);
const assets=new Map([['/',[readFileSync(join(__dirname,'index.html')),'text/html']],['/probe.js',[readFileSync(join(__dirname,'probe.js')),'text/javascript']]]);
const base={kind:'blob',mime:'application/octet-stream',size:64,count:1,note:false,split:false,fault:'none',commit:false};
const c=(label,options={})=>({label,...base,...options});
const core=[
 c('body-only',{note:true,count:0}),c('single-string',{kind:'string'}),
 c('single-arraybuffer',{kind:'arraybuffer'}),c('single-uint8array',{kind:'uint8array'}),
 c('single-blob'),c('single-file',{kind:'file'}),
 c('empty-blob',{size:0}),c('mid-octet-blob',{size:262144}),
 c('mid-png-mime-blob',{size:262144,mime:'image/png'}),
 c('multi-mixed-one-tx',{count:2,note:true}),c('multi-mixed-split',{count:2,note:true,split:true}),
 c('mixed-explicit-abort',{note:true,fault:'abort'}),
 c('mixed-quota-sim',{note:true,fault:'quota-sim'}),
 c('mixed-explicit-commit',{note:true,commit:true})
];
const extras=[c('persistent-single-blob'),c('persistent-file',{kind:'file'}),c('persistent-multi',{count:2,note:true}),
 c('persistent-split',{count:2,note:true,split:true}),c('persistent-abort',{note:true,fault:'abort'}),
 c('https-single-blob'),c('https-mixed-abort',{note:true,fault:'abort'})];
function limit(p,ms,label){
 let timer;
 return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('deadline:'+label+':'+ms)),ms);})]).finally(()=>clearTimeout(timer));
}
function listener(req,res) {
 const item=assets.get(req.url);
 if(!item)return res.writeHead(404).end();
 return res.writeHead(200,{'Content-Type':item[1],'Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self'"}).end(item[0]);
}
async function connect(server) {await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));return server.address().port;}
const oracle=c=>{
 const b=c.kind==='string'?Buffer.from('x'.repeat(c.size)):Buffer.from(Uint8Array.from({length:c.size},(_,i)=>(i*17+3)&255));
 const sha=createHash('sha256').update(b).digest('hex');
 const name={string:'String',arraybuffer:'ArrayBuffer',uint8array:'Uint8Array',blob:'Blob',file:'File'}[c.kind];
 return {
   notes:c.note&&(c.split||c.fault==='none')?[['note-1',{id:'note-1',text:'Synthetic memo'}]]:[],
   files:Array.from({length:c.fault==='none'?c.count:0},(_,i)=>({
     id:'file-'+i,kind:name,actualName:c.kind==='file'?'synthetic.bin':null,
     actualMime:/^(blob|file)$/.test(c.kind)?c.mime:null,metaName:'synthetic.bin',metaMime:c.mime,noteId:'note-1',size:c.size,sha
   }))
 };
};
(async()=>{
 const engine=process.argv[2];
 const type={chromium,webkit}[engine];
 assert(type,'choose chromium or webkit');
 const executablePath=process.env.BROWSER_EXECUTABLE||undefined;
 const args={headless:true,executablePath};
 const scratch=mkdtempSync(join(tmpdir(),'memo-da-profile-'));
 const http=createServer(listener);
 const p=await connect(http);const home='http://127.0.0.1:'+p;
 let secure=null, secureHome=null;
 if(process.env.SKIP_HTTPS!=='1'){
   const key=join(scratch,'key.pem'),cert=join(scratch,'cert.pem');
   execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-noenc','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
   secure=https.createServer({key:readFileSync(key),cert:readFileSync(cert)},listener);
   secureHome='https://127.0.0.1:'+await connect(secure);
 }
 const browser=await type.launch(args);
 const ephem=await browser.newContext({ignoreHTTPSErrors:true}); // the only TLS URL is this process's own synthetic loopback server
 const profile=join(scratch,'persistent');
 let persist=await type.launchPersistentContext(profile,args);
 const v=browser.version();
 out({kind:'environment',engine,version:v,node:process.version,pw:require('playwright/package.json').version,httpsCertificate:secure?'untrusted synthetic loopback only':'not tried'});
 let pos=0, bad=0;
 const audit=[];
 let pendingPersistent=false;
 for (const cfg of [...core,...extras]) {
   const isPersistent=cfg.label.startsWith('persistent-'), isTls=cfg.label.startsWith('https-');
   const url=isTls?secureHome:home; if(!url)continue;
   for(const obs of [false,true]){
     if(pendingPersistent&&isPersistent) {out({kind:'skipped-after-deadline',case:cfg.label,obs});continue;}
     const ctx=isPersistent?persist:ephem;
     const trial=cfg.label+'-'+Number(obs);
     out({kind:'trial-start',trial,obs,profile:isPersistent?'persistent':'ephemeral',transport:isTls?'https-untrusted-loopback':'http-loopback',cfg,hostUs:stamp()});
     const host=(source,stage,detail,tx)=>out({kind:'event',trial,source,stage,detail,tx,hostUs:stamp()});
     const page=await ctx.newPage();
     const receive=(msg)=>{
       if(msg.type()!=='debug'||!msg.text().startsWith('DA-OBS '))return;
       const e=JSON.parse(msg.text().slice(7));
       host('write-page',e.stage,e.d,e.tx);
     };
     page.on('console',receive);
     await page.goto(url,{timeout:4000});
     let result, read, error;
     try {
       result=await limit(page.evaluate(({trial,cfg,obs})=>window.runProbe(trial,cfg,obs,(stage,d,tx)=>console.debug('DA-OBS '+JSON.stringify({stage,d,tx}))),{trial,cfg,obs}),3500,'write');
       host('host','promise-resolved',result);
     } catch(e) {
       error=e.message;
       host('host',error.startsWith('deadline:')?'deadline':'promise-rejected',error);
     }
     try {
       const reader=await ctx.newPage();
       await reader.goto(url,{timeout:4000});
       host('host','clean-read-start');
       read=await limit(reader.evaluate(id=>window.readProbe(id),trial),2500,'clean-read');
       host('host','clean-read-end');
       await limit(reader.close(),1500,'reader-close');
     } catch(e) {error ||= e.message;host('host','clean-read-failure',e.message);}
     try {await limit(page.close(),1500,'writer-close');}catch(e){error ||= e.message;}
     const expected=oracle(cfg);
     let matches=false;
     if(read)try{assert.deepEqual(read,expected);matches=true;}catch{}
     const expectUI=cfg.fault==='none'?'COMPLETE':'ABORTED';
     const pass=!error&&matches&&result?.ui===expectUI;
     if(isPersistent) audit.push({trial,cfg,isTls});
     if(isPersistent&&error)pendingPersistent=true;
     pos++; if(!pass)bad++;
     out({kind:'trial-result',trial,error,result,read,expected,matches,pass});
   }
 }
 await limit(persist.close(),5000,'persistent-close');
 persist=await type.launchPersistentContext(profile,args);
 for(const {trial,cfg,isTls} of audit){
   try{
     const pg=await persist.newPage();
     await pg.goto(isTls?secureHome:home,{timeout:4000});
     if(!await pg.evaluate(async id=>(await indexedDB.databases()).some(x=>x.name==='memo-da-synthetic-'+id),trial))throw Error("DB not listed after restart");
     const value=await limit(pg.evaluate(id=>window.readProbe(id),trial),2500,'persistent-restart');
     const expected=oracle(cfg);
     let pass=false;try{assert.deepEqual(value,expected);pass=true;}catch{}
     out({kind:'restart-read',trial,pass,value,expected});
     if(!pass)bad++;
     await pg.close();
   }catch(e){out({kind:'restart-read',trial,pass:false,error:e.message});bad++;}
 }
 out({kind:'summary',pos,bad,restart:audit.length});
 await persist.close();await browser.close();http.close();secure?.close();
 if(bad)process.exitCode=1;
})().catch(e=>{out({kind:'fatal',message:e.message,stack:e.stack});process.exit(2);});
