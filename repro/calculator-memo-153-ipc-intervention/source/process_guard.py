"""Only a single fresh descendant NetworkProcess can be paused. PIDFD, no ambient process signals."""
import json, os, pathlib, signal, sys, time

def stat(pid):
    s=pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(") ",1)[1].split()
    return dict(pid=pid,state=s[0],ppid=int(s[1]),start=s[19],exe=os.readlink(f"/proc/{pid}/exe"),
                uid=pathlib.Path(f"/proc/{pid}").stat().st_uid)

def ancestry(pid, root):
    seen=set()
    while pid>1 and pid not in seen:
        if pid==root: return True
        seen.add(pid); pid=stat(pid)['ppid']
    return False

def status_all(pid):
    return {p.name: p.joinpath('stat').read_text().rsplit(") ",1)[1].split()[0]
            for p in pathlib.Path(f"/proc/{pid}/task").iterdir()}

def dump(path,data):
    with open(path,'x') as f: json.dump(data,f); f.write('\n')

def clock(): return dict(epochNs=time.time_ns(),monotonicNs=time.monotonic_ns())

def main():
    pid, root, start, cache, out=sys.argv[1:]
    pid,root=int(pid),int(root); out=pathlib.Path(out)
    cache=pathlib.Path(cache).resolve()
    assert root==os.getppid() and out.is_dir()
    before=stat(pid)
    assert before['uid']==os.getuid() and before['start']==start and ancestry(pid,root)
    assert pathlib.Path(before['exe']).name in ('WebKitNetworkProcess','WPENetworkProcess')
    assert pathlib.Path(before['exe']).resolve().is_relative_to(cache)
    assert before['state'] not in ('T','t','Z','X')
    fd=os.pidfd_open(pid)
    assert stat(pid)==before or (stat(pid)['start']==start and stat(pid)['exe']==before['exe'])
    stopped=False
    ready=False
    receipt=dict(before=before,root=root,signals=[],ready=False,releaseReason=None)
    def term(signum, frame): raise InterruptedError(f"signal {signum}")
    signal.signal(signal.SIGTERM,term); signal.signal(signal.SIGINT,term)
    try:
        receipt['signals'].append(dict(signal='STOP',**clock()))
        stopped=True
        signal.pidfd_send_signal(fd,signal.SIGSTOP)
        limit=time.monotonic()+0.75
        while time.monotonic()<limit:
            states=status_all(pid)
            if states and all(s=='T' for s in states.values()):
                ready=True; break
            time.sleep(.005)
        receipt['statesAtReady']=states; receipt['ready']=ready
        if not ready: raise RuntimeError('all threads group-stop not confirmed')
        receipt['readyClock']=clock()
        dump(out/'ready.json',receipt)
        deadline=time.monotonic()+4
        while time.monotonic()<deadline and not (out/'release').exists():
            time.sleep(.005)
        receipt['releaseReason']='controller' if (out/'release').exists() else 'watchdog'
    except BaseException as e:
        receipt['error']=f'{type(e).__name__}: {e}'
        raise
    finally:
        if stopped:
            receipt['signals'].append(dict(signal='CONT',**clock()))
            try:
                signal.pidfd_send_signal(fd,signal.SIGCONT);receipt['resumeSent']=True
            except ProcessLookupError:
                receipt['resumeSent']=False
            try:
                until=time.monotonic()+.75
                while time.monotonic()<until:
                    states=status_all(pid)
                    if states and not any(s=='T' for s in states.values()): break
                    time.sleep(.005)
                receipt['statesAfterResume']=states
            except (FileNotFoundError,ProcessLookupError): receipt['statesAfterResume']=None
        os.close(fd)
        dump(out/'guard-final.json',receipt)
if __name__=='__main__': main()
