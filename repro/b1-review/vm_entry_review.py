"""Fixed VM endpoint. Only authenticates a ledger transition. Never launches a target."""
import socket
import struct
import platform
import subprocess
import grp
import pwd
import sys
from pathlib import Path
from protocol import *
from fingerprint_review import fingerprint
from wire import Wire,serve
from arming import announce,dispatch_budget,checked_activation,verify_bound
from timing import Budget,Observation

APP=Path("/nonexistent/b1-public-example/app")
CONF=Path("/nonexistent/b1-public-example/config")
DB=Path("/nonexistent/b1-public-example/state/ledger")
UNITS=Path("/nonexistent/b1-public-example/units")


def unit(t,role):
    return "wkb-"+t["id"]+"-"+role+".service"


def immutable(path):
    current=Path("/")
    for n in path.parts[1:]:
        current/=n
        st=current.lstat()
        need(not stat.S_ISLNK(st.st_mode) and st.st_uid==0 and not st.st_mode&0o022,
             "untrusted installation path")
    need(stat.S_ISREG(st.st_mode) and st.st_nlink==1 and 0<st.st_size<=MAX,"asset type")
    return path.read_bytes()


def accounts(plan,users,groups,lookup):
    for t in plan["trials"]:
        for r in ("target","observer"):
            uid=t[r]
            name="wkb"+str(uid)
            u,g=lookup(uid,name)
            need(u.pw_uid==u.pw_gid==g.gr_gid==uid and u.pw_name==g.gr_name==name
                 and u.pw_shell=="/usr/sbin/nologin" and u.pw_dir=="/nonexistent"
                 and not g.gr_mem and [a.pw_name for a in users
                  if a.pw_name==name or a.pw_uid==uid or a.pw_gid==uid]==[name]
                 and [a.gr_name for a in groups if a.gr_name==name or a.gr_gid==uid]==[name]
                 and not any(name in a.gr_mem for a in groups),"account collision")


def provisioned(plan):
    def lookup(uid,name):
        u,g=pwd.getpwuid(uid),grp.getgrgid(uid)
        need(u==pwd.getpwnam(name) and g==grp.getgrnam(name) and set(os.getgrouplist(name,uid))=={uid},
             "NSS mismatch")
        return u,g
    accounts(plan,pwd.getpwall(),grp.getgrall(),lookup)
    reserved={t[r] for t in plan["trials"] for r in ("target","observer")}
    for path in Path("/proc").iterdir():
        if path.name.isdecimal():
            try:
                rows=(path/"status").read_text().splitlines()
            except FileNotFoundError:
                continue
            ids=[int(v) for row in rows if row.startswith(("Uid:","Gid:","Groups:")) for v in row.split()[1:]]
            need(len(ids)>=8 and not reserved.intersection(ids),"existing process")


def properties(n):
    fields="Id,LoadState,FragmentPath,DropInPaths,ActiveState,MainPID,InvocationID,User,Group,Type,Restart,KillMode,TasksMax,RuntimeMaxUSec,TimeoutStopUSec,NoNewPrivileges,Delegate,SendSIGKILL,Names,Job,NeedDaemonReload,ExecStart,CapabilityBoundingSet,RefuseManualStart,ExecMainStartTimestampMonotonic,ExecMainExitTimestampMonotonic,ActiveEnterTimestampMonotonic,NRestarts,ExecMainCode,ExecMainStatus,ExecMainPID"
    raw=subprocess.check_output(["/usr/bin/systemctl","show",n,"--all","--no-pager","-p",fields],
                                 env={"LANG":"C","PATH":"/usr/bin:/bin"},timeout=1,text=True)
    pairs=[line.split("=",1) for line in raw.splitlines()]
    need(len(dict(pairs))==len(pairs),"property list")
    return dict(pairs)


def effective(t,role,inv=None,*,finished=False):
    n=unit(t,role)
    p=properties(n)
    uid=str(0 if role=="recovery" else t[role])
    wanted=dict(Id=n,LoadState="loaded",FragmentPath=str(UNITS/n),DropInPaths="",User=uid,Group=uid,
                Type="exec",Restart="no",KillMode="control-group",TasksMax="4" if role=="recovery" else "1",
                RuntimeMaxUSec={"observer":"18s","target":"12s","recovery":"25s"}[role],
                TimeoutStopUSec="2s",NoNewPrivileges="yes",Delegate="no",SendSIGKILL="yes")
    enabled=t["case"]=="P-N" and role=="recovery"
    wanted.update(Names=n,NeedDaemonReload="no",CapabilityBoundingSet="",NRestarts="0",
                  RefuseManualStart="no" if enabled else "yes")
    need(p.get("Job") in ("","0"),"queued job or unknown")
    command=("/usr/bin/python3.12 -I -B "+str(APP/"gate.py")+" entry "+t["id"]) if enabled else "/usr/bin/false"
    raw=p.get("ExecStart","")
    fields=[part.strip() for part in raw.strip().removeprefix("{").removesuffix("}").split(";")]
    need(raw.count("{")==raw.count("}")==raw.count("argv[]=")==1 and
         fields[:3]==["path="+command.split()[0],"argv[]="+command,"ignore_errors=no"],
         "wrong command")
    if not enabled or (inv is None and not finished):
        need(p.get("InvocationID") in ("","0"*32) and all(p.get(k) in ("","0") for k in
             ("ExecMainStartTimestampMonotonic","ExecMainExitTimestampMonotonic","ActiveEnterTimestampMonotonic",
              "ExecMainPID","ExecMainCode","ExecMainStatus")),
             "past activity or missing status")
    if role=="recovery" and inv is not None:
        wanted.update(InvocationID=inv,MainPID=str(os.getpid()),ActiveState="active")
    elif enabled and finished:
        need(p.get("ActiveState") in ("inactive","failed"),"recovery still running")
        wanted.update(MainPID="0")
    else:
        wanted.update(MainPID="0",ActiveState="inactive")
    need(all(p.get(k)==v for k,v in wanted.items()),"manager readback "+n)
    return p


def material():
    need(False,"PUBLIC REVIEW COPY: execution disabled")
    need(os.getuid()==os.geteuid()==0 and platform.node()=="example.invalid","VM owner")
    need(Path(__file__)==APP/"gate.py" and sys.flags.isolated and sys.dont_write_bytecode,"fixed interpreter")
    d=directory(CONF,0)
    try:
        trust=decode(read(d,"trust.json"))
        sk=Ed25519PrivateKey.from_private_bytes(bytes.fromhex(decode(read(d,"key.json"))))
    finally:
        os.close(d)
    p=Policy(immutable(APP/"policy.json"),trust)
    need(not p.test and p.trust["machine"]==digest(Path("/etc/machine-id").read_bytes()),"machine")
    return p,sk


def validate_release(p):
    manifest=immutable(APP/"release.json")
    need(digest(manifest)==p.trust["release"],"untrusted release")
    index=decode(manifest)
    expected={"gate.py","host.py","policy.json","participant.py","accounts.conf","deps.json"}
    units={unit(t,r) for t in p.plan["trials"] for r in ("target","observer","recovery")}
    need(set(index)==expected|units and {a.name for a in APP.iterdir()}==expected|{"release.json"},
         "release files")
    for n in expected|units:
        need(digest(immutable((UNITS if n in units else APP)/n))==index[n],"asset changed "+n)
    need(json.loads(immutable(APP/"deps.json"))==fingerprint(),"dependency mismatch")


def active_keys(p):
    d=directory(CONF,0)
    try:
        need(names(d)=={"key.json","trust.json"} and read(d,"trust.json")==encode(p.trust),
             "revoked or changed trust")
        sk=Ed25519PrivateKey.from_private_bytes(bytes.fromhex(decode(read(d,"key.json"))))
        need(public(sk)==p.trust["vm"],"rotated key")
    finally:
        os.close(d)


def verify_vm(p,inv=None):
    active_keys(p)
    validate_release(p)
    provisioned(p.plan)
    for t in p.plan["trials"]:
        need(not os.path.lexists(t["destination"]),"existing output")
        for r in ("target","observer","recovery"):
            effective(t,r,inv if t["case"]=="P-N" else None)
    with locked(DB) as d:
        inspect(d,p,False)


def session(p,sk,inv=None,deadline=None):
    boot=Path("/proc/sys/kernel/random/boot_id").read_text().strip().replace("-","")
    def check(i):
        need(i in (0,1),"P-T and live review not authorized")
        active_keys(p)
        validate_release(p)
        provisioned(p.plan)
        t=p.plan["trials"][0]
        need(not os.path.lexists(t["destination"]),"output exists")
        for role in ("recovery","target","observer"):
            effective(t,role,inv)
    return Receiver(p,sk,DB,boot,check,inv,deadline)



def boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip().replace("-","")


def sample_units(p,inv=None,*,finished=False):
    states={}
    for t in p.plan["trials"]:
        for r in ("target","observer","recovery"):
            states[unit(t,r)]=effective(t,r,inv if t["case"]=="P-N" else None,finished=finished)
    return dict(boot=boot_id(),sample_ns=mono(),manager_us=time.monotonic_ns()//1000,states=states,continuous="UNKNOWN")


def state_write(name,obj):
    with locked(DB.parent/"observations" if name=="timing.json" else DB.parent) as d:
        put(d,name,obj)


def state_read(name):
    with locked(DB.parent/"observations" if name=="timing.json" else DB.parent) as d:
        return decode(read(d,name))


def ensure_clean(p):
    with locked(DB.parent) as d:
        need(names(d)=={"ledger","observations"},"unexpected prior attempt")
    with locked(DB.parent/"observations") as d:
        need(not names(d),"non-empty observations")
    for trial in p.plan["trials"]:
        for prefix in ("/nonexistent/b1-public-example/run-","/nonexistent/b1-public-example/observer-"):
            need(not os.path.lexists(prefix+trial["id"]),"runtime collision")


def watch(p,sk):
    # Signed snapshots, never a claim of continuous absence.
    active_keys(p)
    validate_release(p)
    provisioned(p.plan)
    return sign(sk,"snapshot",sample_units(p))


def check_arm(p,record,rows,boot):
    need(set(record)=={"before","hello","approval"} and len(rows)>=1,"arm shape")
    before=opened(p.trust["vm"],"snapshot",record["before"])
    hello=opened(p.trust["vm"],"standby",record["hello"])
    arm=opened(p.trust["host"],"arm",record["approval"])
    expected={unit(t,r) for t in p.plan["trials"] for r in ("target","observer","recovery")}
    first=rows[0]["msg"]["body"]["challenge"]["msg"]["body"]
    need(before["boot"]==first["boot"]==boot==hello["subject"]["boot"] and
         first["mono"]<=before["sample_ns"]<=hello["vm_ns"] and
         set(before["states"])==expected and before["continuous"]=="UNKNOWN" and
         hello["subject"]["reservation"]==h(rows[0]) and hello["before"]==h(record["before"]) and
         arm==dict(hello=h(record["hello"]),reservation=h(rows[0])),"arm continuity")
    return before


def post(p,sk):
    validate_release(p)
    provisioned(p.plan)
    with locked(DB) as d:
        rows=inspect(d,p,False)
    need(len(rows)==2,"incomplete ledger")
    record=state_read("arm.json")
    before=check_arm(p,record,rows,boot_id())
    stamp=state_read("timing.json")
    body=opened(p.trust["vm"],"ledger-only",stamp)
    r,during=body["result"],body["snapshot"]
    now=sample_units(p,finished=True)
    name=unit(p.plan["trials"][0],"recovery")
    old,end=during["states"][name],now["states"][name]
    c=rows[1]["msg"]["body"]["challenge"]["msg"]["body"]
    need(before["boot"]==during["boot"]==now["boot"]==c["boot"] and
         r["arm"]==h(record) and r["receipt"]==h(rows[1]) and r["decision"]=="HOLD" and
         r["executionAllowed"] is False and r["release"]=="NOT_SENT" and
         before["sample_ns"]<=c["mono"]<=r["consumed_ns"]<=during["sample_ns"]<=now["sample_ns"]
         and r["consumed_ns"]<r["budget"]["limits"]["consume"] and
         r["inv"]==c["invocation"]==old["InvocationID"]==end["InvocationID"] and
         old["MainPID"]==end["ExecMainPID"] and end["ExecMainCode"]=="1" and end["ExecMainStatus"]=="78"
         and during["continuous"]==now["continuous"]=="UNKNOWN"
         and set(during["states"])==set(now["states"])==set(before["states"])
         and all(end[k]==old[k] for k in ("ExecMainStartTimestampMonotonic","ActiveEnterTimestampMonotonic"))
         and 0<int(old["ExecMainStartTimestampMonotonic"])<=int(old["ActiveEnterTimestampMonotonic"])
         <=during["manager_us"]<=int(end["ExecMainExitTimestampMonotonic"])<=now["manager_us"],
         "post evidence incomplete")
    with locked(DB.parent) as d:
        need(names(d)=={"arm.json","ledger","observations"},"foreign state")
    with locked(DB.parent/"observations") as d:
        need(names(d)=={"timing.json"},"foreign observation")
    return sign(sk,"post",dict(snapshot=now,arm=h(record),stamp=h(stamp),receipt=h(rows[1]),
                continuous_absence="UNKNOWN",ack="UNKNOWN",decision="HOLD",executionAllowed=False))


def relay(p,sk,t,sockname):
    need(False,"PUBLIC REVIEW COPY: execution disabled")
    limit=mono()+p.plan["limits_s"]["relay_prepare"]*NS
    channel=Wire(end=limit)
    verify_vm(p)
    ensure_clean(p)
    before=watch(p,sk)
    with locked(DB) as d:
        rows=inspect(d,p,False)
    hello=announce(p,sk,rows,boot_id(),h(before))
    channel.send(hello)
    approval=channel.get()
    b=dispatch_budget(p,rows,boot_id(),hello,approval)
    # Burn the sole dispatch before asking the manager, including when its reply is lost.
    active_keys(p)
    ensure_clean(p)
    record=dict(hello=hello,approval=approval,before=before)
    state_write("arm.json",record)
    need(state_read("arm.json")==record,"arm changed")
    check_arm(p,record,rows,boot_id())
    channel.end=b.dispatch
    active_keys(p)
    remaining=(b.dispatch-mono())/NS
    need(remaining>0,"dispatch expired")
    name=unit(t,"recovery")
    subprocess.run(["/usr/bin/systemctl","start","--no-block",name],timeout=min(1,remaining),
                   check=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                   env={"LANG":"C","PATH":"/usr/bin:/bin"})
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as link:
        while True:
            remaining=(b.dispatch-mono())/NS
            need(remaining>0,"activation unavailable")
            link.settimeout(remaining)
            try:
                link.connect(sockname)
                break
            except (FileNotFoundError,ConnectionRefusedError):
                time.sleep(min(.005,remaining))
        pid,uid,gid=struct.unpack("3i",link.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
        mgr=properties(name)
        need(pid>1 and uid==gid==0 and mgr["MainPID"]==str(pid),"wrong service peer")
        inner=Wire(link.fileno(),link.fileno(),end=b.dispatch)
        activation=inner.get()
        inv=verify_bound(p,hello,approval,activation)
        need(inv==mgr["InvocationID"] and mgr["ActiveState"]=="active","wrong service invocation")
        b.activate(activation["msg"]["body"]["unit_ns"])
        channel.send(activation)
        inner.end=channel.end=b.at("consume")
        inner.send(channel.get())
        channel.send(inner.get())
        inner.send(channel.get())
        channel.send(inner.get())
        inner.end=channel.end=b.at("save")
        channel.send(inner.get())


def finish(p,sk,b,inv,receipt,committed,channel,record):
    model=Observation(b,p.plan["trials"][0],receipt,committed)
    need(state_read("arm.json")==record,"arm lost")
    result=dict(arm=h(record),receipt=receipt,inv=inv,decision="HOLD",executionAllowed=False,
                mode="LEDGER_ONLY",consumed_ns=committed,release="NOT_SENT",
                target_exit="NOT_TESTED",residual="UNKNOWN",budget=model.b.report())
    b.before("save",mono())
    snapshot=sample_units(p,inv)
    need(snapshot["boot"]==boot_id(),"changed boot")
    provisioned(p.plan)
    stamp=sign(sk,"ledger-only",dict(result=result,snapshot=snapshot))
    b.before("save",mono())
    state_write("timing.json",stamp)
    need(encode(state_read("timing.json"))==encode(stamp),"save mismatch")
    ended=mono()
    b.before("save",ended)
    result.update(reread_ns=ended,ledger_readback="MATCH",continuous_absence="UNKNOWN")
    channel.send(sign(sk,"timing",result))


def entry(p,sk,t,sockname):
    need(False,"PUBLIC REVIEW COPY: execution disabled")
    inv=os.environ.get("INVOCATION_ID")
    need(token(inv,32),"missing activation")
    record=state_read("arm.json")
    hello,approval=record["hello"],record["approval"]
    with locked(DB) as d:
        rows=inspect(d,p,False)
    check_arm(p,record,rows,boot_id())
    own=effective(t,"recovery",inv)
    b=checked_activation(p,rows,boot_id(),hello,approval,inv,int(own["ExecMainStartTimestampMonotonic"]),int(own["ActiveEnterTimestampMonotonic"]))
    activation=sign(sk,"activation",dict(inv=inv,unit_ns=b.unit,hello=h(hello),approval=h(approval)))
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
        s.bind(sockname)
        os.chmod(sockname,0o600)
        s.listen(1)
        remaining=(b.dispatch-mono())/NS
        need(remaining>0,"no activation headroom")
        s.settimeout(remaining)
        conn,_=s.accept()
        with conn:
            peer=struct.unpack("3i",conn.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
            need(peer[0]>1 and peer[1:]==(0,0),"wrong relay")
            wire=Wire(conn.fileno(),conn.fileno(),end=b.dispatch)
            wire.send(activation)
            wire.end=b.at("consume")
            receiver=session(p,sk,inv,wire.end)
            packet=wire.get()
            need(set(packet)=={"request"},"entry only")
            def ask(c):
                wire.send(c)
                return wire.get()
            row=receiver.handle(packet,ask)
            committed=mono()
            b.before("consume",committed)
            wire.send(row)
            wire.end=b.at("save")
            finish(p,sk,b,inv,h(row),committed,wire,record)
    raise SystemExit(78)


def cli(args):
    need(False,"PUBLIC REVIEW COPY: execution disabled")
    p,sk=material()
    if args==["post"]:
        print(encode(post(p,sk)).decode(),end="")
        return
    if args==["verify"]:
        verify_vm(p)
        ensure_clean(p)
        print(encode(watch(p,sk)).decode(),end="")
        return
    if args==["inspect"]:
        wire=Wire()
        query=wire.get()
        need(set(query)=={"query"},"inventory only")
        wire.send(session(p,sk).handle(query,None))
        return
    if args==["exchange"]:
        ensure_clean(p)
        wire=Wire()
        packet=wire.get()
        need(set(packet)=={"request"},"reservation only")
        def respond(c):
            wire.send(c)
            return wire.get()
        wire.send(session(p,sk,deadline=wire.end).handle(packet,respond))
        return
    t=p.plan["trials"][0]
    sockname="/nonexistent/b1-public-example/run-"+t["id"]+"/authorization.sock"
    if args==["relay"]:
        return relay(p,sk,t,sockname)
    need(args==["entry",t["id"]],"not the P-N entry")
    return entry(p,sk,t,sockname)


if __name__=="__main__":
    try:
        cli(sys.argv[1:])
    except Exception as e:
        print("HOLD",type(e).__name__,file=sys.stderr)
        raise SystemExit(78)

