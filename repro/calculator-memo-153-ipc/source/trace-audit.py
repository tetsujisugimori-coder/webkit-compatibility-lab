"""Independent raw reconstruction: trace only synthetic key-bearing successful Unix socket calls.
Does not decode WebKit IPC enums or claim current-map function entry/exit."""
import json, pathlib, re, sys
root=pathlib.Path(sys.argv[1])
s=json.loads((root/'browser/summary.json').read_text())
traces={}
for p in (root/'native').glob('ipc.*'):
    if p.suffix[1:].isdigit(): traces[int(p.suffix[1:])]=p
pattern=re.compile(r'^(\d+\.\d+)\s+(sendmsg|recvmsg)\((.*)\)\s+=\s+(\d+)\s+<(\d+\.\d+)>')
result=[]
for r in s['rows']:
    d={'case':r['name'],'mode':r['mode'],'iteration':r['iteration'],'key':r['key'],'actual':None,'target':None,'trace':[]}
    initial,target=('A','B') if r['name']=='A-to-B' else ('B','A')
    try:
        checkpoint=json.loads((root/'browser'/f"{r['name']}-{r['mode']}-{r['iteration']}"/'immediate.json').read_text())
        assert checkpoint['immediate']==r['immediate'] and checkpoint['key']==r['key']
        raw=checkpoint['immediate'];d['actual']=raw['actual'];d['target']=target
        assert raw['expected']==target and raw['status']==('PASS' if raw['actual']==target else 'FAIL')
        assert r['preWarm']=={'writer':initial,'receiver':initial} or r['preWarm']=={'receiver':initial,'writer':initial}
        assert r['writer']['before']==initial and r['writer']['after']==target
        assert r['HOLD'] and not r['executionAllowed']
        membership={}
        for p in r['processesBefore']+r.get('processesAfter',[]):
            for t in p['threads']: membership[t]=(p['pid'],pathlib.Path(p['exe']).name)
        start=r['writerStart']['epochMs']/1000
        end=r['end']['epochMs']/1000
        for tid,(pid,role) in membership.items():
            if tid not in traces: continue
            for no,line in enumerate(traces[tid].open(errors='replace'),1):
                if r['key'] not in line or 'UNIX' not in line: continue
                m=pattern.match(line)
                if not m or int(m[4])<=0: continue
                ts=float(m[1]);duration=float(m[5]);completed=ts+duration
                if completed<start-.002 or ts>end+.002: continue
                sock=re.search(r'UNIX(?:-STREAM)?:\[(\d+)(?:->(\d+))?\]',m[3])
                d['trace'].append({'tid':tid,'pid':pid,'role':role,'call':m[2],'start':ts,'end':completed,
                                   'socket':sock.group(1) if sock else None,'peer':sock.group(2) if sock and sock.group(2) else None,'line':no})
        d['trace'].sort(key=lambda x:x['end'])
        net=r['network']['pid']
        d['networkReceive']=sum(x['pid']==net and x['call']=='recvmsg' for x in d['trace'])
        d['networkSend']=sum(x['pid']==net and x['call']=='sendmsg' for x in d['trace'])
        d['contentSend']=sum(x['pid']!=net and 'WebProcess' in x['role'] and x['call']=='sendmsg' for x in d['trace'])
        d['contentReceive']=sum(x['pid']!=net and 'WebProcess' in x['role'] and x['call']=='recvmsg' for x in d['trace'])
        d['lateFinalTwo']=len(r['late']['samples'])==5 and all(x['writer']==x['receiver']==target for x in r['late']['samples'][-2:])
        d['controlled']=False
        if r['mode']=='network-stop':
            g=json.loads((root/'browser'/f"{r['name']}-{r['mode']}-{r['iteration']}"/'guard/guard-final.json').read_text())
            assert g==r['guard'] and g['ready'] and g['resumeSent'] and g['releaseReason']=='controller'
            assert g['before']['pid']==net and set(g['statesAtReady'].values())=={'T'} and set(r['frozenThreads'])=={'T'}
            resume=g['signals'][-1]['epochNs']/1e9
            read_end=r['receiverReturn']['epochMs']/1000
            assert read_end<=r['releaseRequested']['epochMs']/1000<=resume+.001
            before=[x for x in d['trace'] if x['pid']!=net and 'WebProcess' in x['role'] and x['call']=='sendmsg' and x['end']<resume-.001]
            after=[x for x in d['trace'] if x['pid']==net and x['call']=='recvmsg' and x['end']>=resume-.001]
            d['writerSocketToNetwork']=any(x['peer'] is not None and x['peer']==y['socket'] for x in before for y in after)
            d['contentSendBeforeResume']=len(before); d['networkReceiveAfterResume']=len(after)
            d['networkReceiveBeforeResume']=sum(x['pid']==net and x['call']=='recvmsg' and x['end']<resume-.001 for x in d['trace'])
            d['controlled']=raw['actual']==initial and d['lateFinalTwo']
        d['status']='RECONSTRUCTED'
    except (AssertionError,KeyError,TypeError,FileNotFoundError) as e: d['status']='UNKNOWN';d['reason']=str(e)
    result.append(d)
print(json.dumps({'planned':s['planned'],'actual':len(result),'traceFiles':len(traces),'rows':result,
 'limitations':'Key-bearing Unix IPC candidate; no exact generated message enum decoding or native map function entry. Syscall epoch is approximate, guard/process ordering independent. B-to-A is a separate-task mechanism control, not same-task ABA reproduction.'},indent=2))
