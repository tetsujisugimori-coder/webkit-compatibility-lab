"""Read raw checkpoints and synthetic-only native call receipts independently."""
import json,pathlib,sys,re
root=pathlib.Path(sys.argv[1]);summary=json.loads((root/'browser/summary.json').read_text());results=[]
for row in summary['rows']:
    case,mode,i=row['name'],row['mode'],row['iteration']
    d={'case':case,'mode':mode,'iteration':i,'key':row['key'],'raw':'UNKNOWN','control':'UNKNOWN','native':'UNKNOWN'}
    path=root/'browser'/f'{case}-{mode}-{i}'
    initial,target=('A','B') if case=='A-to-B' else ('B','A')
    try:
        ck=json.loads((path/'immediate.json').read_text());raw=ck['immediate']
        assert ck['key']==row['key'] and raw==row['immediate'] and raw['actual']==ck['receiver']['actual']
        assert raw['expected']==target and raw['status']==('PASS' if raw['actual']==target else 'FAIL')
        assert row['preWarm']['writer']==row['preWarm']['receiver']==initial
        assert ck['writer']['requested']==ck['writer']['after']==target and ck['writer']['before']==initial
        assert row['HOLD'] and not row['executionAllowed'] and ck['HOLD'] and not ck['executionAllowed']
        d['raw']=raw['status'];d['actual']=raw['actual'];d['target']=target
        samples=row['late']['samples']
        d['lateFinalTwo']=row['late']['complete'] and [x['targetMs'] for x in samples]==[0,10,50,100,250] and all(x['receiver']==x['writer']==target for x in samples[-2:])
        resume=None
        if mode=='network-stop':
            g=json.loads((path/'guard/guard-final.json').read_text())
            assert g['ready'] and g['resumeSent'] and g['releaseReason']=='controller'
            assert g['before']['pid']==row['network']['pid'] and g['before']['start']==row['network']['start']
            assert set(g['statesAtReady'].values())=={'T'} and set(row['frozenThreads'])=={'T'}
            assert g['statesAfterResume'] and 'T' not in g['statesAfterResume'].values()
            resume=g['signals'][-1]['monotonicNs']
            assert g['signals'][0]['signal']=='STOP' and g['signals'][-1]['signal']=='CONT'
            assert g['readyClock']['monotonicNs'] < resume and row['writerStart']['monoMs']<=row['receiverReturn']['monoMs']<=row['releaseRequested']['monoMs']
            assert row['receiverReturn']['epochMs']*1000000<=g['signals'][-1]['epochNs']+1000000
            d['control']='STALE_THEN_MATCH' if raw['actual']==initial and d['lateFinalTwo'] else 'NOT_STALE' if raw['status']=='PASS' else 'OTHER'
            d['stopDurationMs']=(resume-g['readyClock']['monotonicNs'])/1e6
        else:d['control']='NORMAL'
        # Parse only exact expected records and PIDs from process snapshot, not all text.
        processes={p['pid']:pathlib.Path(p['exe']).name for p in row['processesBefore']+row.get('processesAfter',[])}
        loads=[];events=[];malformed=0
        for line in (path/'native-observer.txt').read_text().splitlines():
            x=line.split()
            try:
                if x[0]=='LOAD' and len(x)==6:
                    pid,tid,role,mono,epoch=int(x[1]),int(x[2]),x[3],int(x[4]),int(x[5]);loads.append({'pid':pid,'role':role})
                elif x[0]=='IPC' and len(x)==12:
                    pid,tid,role,call,mono,epoch,inode,n,scanned,hashval,key=int(x[1]),int(x[2]),x[3],x[4],int(x[5]),int(x[6]),int(x[7]),int(x[8]),int(x[9]),x[10],x[11]
                    assert key==row['key'] and call in ('send','recv') and n>0 and scanned>0 and len(hashval)==16
                    if processes.get(pid)==role and epoch>=row['writerStart']['epochMs']*1000000-1000000:
                        events.append(dict(pid=pid,tid=tid,role=role,call=call,mono=mono,epoch=epoch,inode=inode,bytes=n,scanned=scanned,hash=hashval))
                else:malformed+=1
            except (IndexError,ValueError,AssertionError):malformed+=1
        events.sort(key=lambda x:x['mono'])
        net=row['network']['pid']
        is_web=lambda x:x['role'] in ('WebKitWebProcess','WPEWebProcess')
        a=[x for x in events if is_web(x) and x['call']=='send' and (resume is None or x['mono']<resume)]
        b=[x for x in events if x['pid']==net and x['call']=='recv' and (resume is None or x['mono']>=resume)]
        c=[x for x in events if x['pid']==net and x['call']=='send' and (resume is None or x['mono']>=resume)]
        z=[x for x in events if is_web(x) and x['call']=='recv' and (resume is None or x['mono']>=resume)]
        def same(a,b):return a['hash']==b['hash'] and a['bytes']==b['bytes'] and a['scanned']==b['scanned']==a['bytes']
        incoming=[(x,y) for x in a for y in b if same(x,y)]
        outgoing=[(x,y) for x in c for y in z if same(x,y)]
        pair=[(x,y,v,w) for x,y in incoming for v,w in outgoing if x['pid']!=w['pid'] and y['mono']<=v['mono']]
        d.update(loads=loads,events=events,malformed=malformed,contentSend=len(a),networkRecv=len(b),networkSend=len(c),contentRecv=len(z),matchingIncoming=len(incoming),matchingOutgoing=len(outgoing),distinctProcessPairs=len(pair))
        if resume is not None:
            d['networkRecvDuringPause']=sum(x['pid']==net and x['call']=='recv' and g['readyClock']['monotonicNs']<=x['mono']<resume for x in events)
        d['native']='KEY_AND_FINGERPRINT_CHAIN' if pair and not malformed else 'PARTIAL' if events else 'ABSENT'
    except (AssertionError,KeyError,FileNotFoundError,ValueError,TypeError) as e:d['reason']=str(e)
    results.append(d)
print(json.dumps({'planned':summary['planned'],'actual':len(results),'rows':results,
 'limitation':'Native wrappers log only key-bearing successful Unix calls, not message enums, exact payload proof, or map function entries. Matching full-message noncryptographic fingerprint is supplementary evidence; group stop and raw checkpoint are separate.'},indent=2))
