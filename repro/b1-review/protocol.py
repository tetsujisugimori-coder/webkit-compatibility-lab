"""One append-only B1-r4 epoch. A receipt never authorizes a later launch."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import time
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.exceptions import InvalidSignature

PLAN = "31f9f40028ff9b3c5318fe9cdf82b22000990df55a6ef903daf48b62edc7bbf4"
DOMAIN = "webkit-b1-r4/ledger/v1"
MAX = 131072
STEPS = ("reserve-n","enter-n","review-n","reserve-t","enter-t")
ZERO = "0"*64
ROOT = "ROOT_LEDGER_R4_ONLY"
TEST = "ISOLATED_TEST"
NS = 1_000_000_000
UNSET = object()


class Hold(ValueError):
    pass


def need(ok, reason):
    if not ok:
        raise Hold(reason)


def encode(x):
    return (json.dumps(x,sort_keys=True,allow_nan=False,separators=(",",":"))+"\n").encode()


def decode(b):
    need(0<len(b)<=MAX,"length")
    x=json.loads(b)
    need(encode(x)==b,"noncanonical or duplicate keys")
    return x


def digest(b):
    return hashlib.sha256(b).hexdigest()


def h(x):
    return digest(encode(x))


def token(v,n=64):
    return type(v) is str and len(v)==n and re.fullmatch("[0-9a-f]+",v) and int(v,16)>0


def public(sk):
    return sk.public_key().public_bytes_raw().hex()


def sign(sk,kind,data):
    msg=dict(protocol=DOMAIN,kind=kind,body=data)
    return dict(msg=msg,sig=sk.sign(encode(msg)).hex())


def opened(pk,kind,s):
    need(type(s) is dict and set(s)=={"msg","sig"} and token(s["sig"],128),"signature encoding")
    msg=dict(protocol=DOMAIN,kind=kind,body=s["msg"]["body"])
    need(encode(s["msg"])==encode(msg),"signature domain")
    try:
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(pk)).verify(bytes.fromhex(s["sig"]),encode(msg))
    except (ValueError,InvalidSignature) as e:
        raise Hold("bad signature") from e
    return msg["body"]


def read(d,n):
    need(re.fullmatch("[a-z0-9.-]+",n) and not n.startswith("."),"invalid filename")
    fd=os.open(n,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_NOATIME,dir_fd=d)
    try:
        st=os.fstat(fd)
        need(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode)==0o600 and st.st_nlink==1
             and st.st_uid==os.geteuid() and 0<st.st_size<=MAX,"private regular file required")
        b=os.read(fd,MAX+1)
        def stamp(s):
            return (s.st_dev,s.st_ino,s.st_mode,s.st_nlink,s.st_size,s.st_ctime_ns,s.st_mtime_ns)
        need(len(b)==st.st_size and stamp(st)==stamp(os.fstat(fd))==
             stamp(os.stat(n,dir_fd=d,follow_symlinks=False)),"changed file")
        return b
    finally:
        os.close(fd)


def put(d,n,x):
    b=encode(x)
    need(0<len(b)<=MAX and re.fullmatch("[a-z0-9-]+[.]json",n),"output")
    fd=os.open(n,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=d)
    try:
        view=memoryview(b)
        while view:
            used=os.write(fd,view)
            need(used>0,"short write")
            view=view[used:]
        os.fsync(fd)
        after=os.fstat(fd)
    finally:
        os.close(fd)
    os.fsync(d)
    need(read(d,n)==b and os.path.samestat(after,os.stat(n,dir_fd=d,follow_symlinks=False)),"write mismatch")


def directory(path,owner):
    path=Path(path)
    need(path.is_absolute() and ".." not in path.parts,"absolute directory required")
    fd=os.open("/",os.O_DIRECTORY|os.O_RDONLY)
    try:
        for part in path.parts[1:]:
            new=os.open(part,os.O_NOFOLLOW|os.O_DIRECTORY|os.O_RDONLY,dir_fd=fd)
            os.close(fd)
            fd=new
            s=os.fstat(fd)
            if owner==0:
                need(s.st_uid==0 and not s.st_mode & 0o022,"insecure root ancestor")
        s=os.fstat(fd)
        need(stat.S_IMODE(s.st_mode)==0o700 and s.st_uid==owner==os.geteuid(),"private ledger")
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextmanager
def locked(path):
    d=directory(path,os.geteuid())
    try:
        fcntl.flock(d,fcntl.LOCK_EX|fcntl.LOCK_NB)
        yield d
        check=directory(path,os.geteuid())
        try:
            need(os.path.samestat(os.fstat(d),os.fstat(check)),"ledger moved")
        finally:
            os.close(check)
    finally:
        os.close(d)


def names(d):
    new=os.open(".",os.O_DIRECTORY|os.O_RDONLY,dir_fd=d)
    try:
        return set(os.listdir(new))
    finally:
        os.close(new)


class Policy:
    def __init__(self,b,trust):
        need(digest(b)==PLAN,"different policy")
        self.plan=json.loads(b)
        self.trust=trust
        need(set(trust)=={"host","vm","machine","epoch","release","profile","expires"} and
             all(token(trust[k]) for k in ("host","vm","machine","epoch","release")) and
             trust["vm"]!=trust["host"] and trust["profile"] in (TEST,ROOT) and
             type(trust["expires"]) is int and trust["expires"]>0,"invalid trust")
        self.test=trust["profile"]==TEST
        need(not self.test or os.geteuid()!=0,"test keys forbidden for root")

    def subject(self,i,prior):
        t=self.plan["trials"][int(i>=3)]
        return dict(step=STEPS[i],plan=PLAN,trial=t,trust=h(self.trust),prior=prior,
                    release=self.trust["release"],machine=self.trust["machine"],
                    limits_s=self.plan["limits_s"],maximum=1,executionAllowed=False)

    def check(self,i,prior,previous,request,challenge=UNSET,grant=UNSET):
        a=opened(self.trust["host"],"request",request)
        s=self.subject(i,prior)
        need(token(a["nonce"]) and type(a["created"]) is int and a["created"]>0 and
             encode(a)==encode(dict(subject=s,nonce=a["nonce"],created=a["created"])),
             "request differs")
        if i==2:
            need(self.test,"real review evidence required")
        if challenge is UNSET:
            return a
        c=opened(self.trust["vm"],"challenge",challenge)
        need(token(c["nonce"]) and token(c["boot"],32) and type(c["mono"]) is int and c["mono"]>0 and
             (token(c["invocation"],32) if i in (1,4) else c["invocation"] is None) and
             encode(c)==encode(dict(request=h(request),nonce=c["nonce"],boot=c["boot"],
                                    invocation=c["invocation"],mono=c["mono"])),"challenge binding")
        if i in (1,4):
            start=previous["challenge"]["msg"]["body"]
            issued=previous["request"]["msg"]["body"]["created"]
            need(start["boot"]==c["boot"] and 0<=c["mono"]-start["mono"]<self.plan["ttl_s"]*NS
                 and 0<=a["created"]-issued<self.plan["ttl_s"],"expired or rebooted")
        if grant is not UNSET:
            proof=opened(self.trust["host"],"grant",grant)
            decision="SYNTHETIC_REVIEW_ONLY" if i==2 else "LEDGER_ONLY"
            need(proof==dict(challenge=h(challenge),request=h(request),decision=decision),
                 "different grant")
        return c

    def verify(self,i,prior,previous,row):
        body=opened(self.trust["vm"],"committed",row)
        need(set(body)=={"request","challenge","grant","status"} and
             body["status"]=="HOLD" and i<len(STEPS),"receipt")
        need(all(type(body[k]) is dict for k in ("request","challenge","grant")), "missing credential")
        self.check(i,prior,previous,body["request"],body["challenge"],body["grant"])
        return body

    def sequence(self,rows):
        previous=None
        prior=ZERO
        for i,row in enumerate(rows):
            previous=self.verify(i,prior,previous,row)
            prior=h(row)
        return prior,previous

    def fresh(self,created,now):
        need(0<=now-created<self.plan["ttl_s"] and now<self.trust["expires"],"expired authorization")


def file(i,kind):
    return STEPS[i]+"-"+kind+".json"


def uid_names(policy,i):
    t=policy.plan["trials"][int(i>=3)]
    return {f"uid-{t[r]}.json":r for r in ("target","observer")}


def uid_record(policy,i,request,role):
    t=policy.plan["trials"][int(i>=3)]
    return dict(uid=t[role],gid=t[role],trial=t["id"],role=role,request=h(request))


def snapshot(d):
    # No unbounded path input. Unknown names are counted, never opened.
    present=names(d)
    need(len(present)<=32,"too many rows")
    known={file(i,k) for i in range(5) for k in ("pending","proof","done")}
    known.update("uid-"+str(n)+".json" for n in range(61041,61045))
    return dict(files=sorted(present & known),foreign=len(present-known))


def inspect(d,p,host):
    info=snapshot(d)
    rows=[]
    expected=set()
    for i in range(len(STEPS)):
        name=file(i,"done")
        if name not in info["files"]:
            break
        row=decode(read(d,name))
        rows.append(row)
        expected.add(name)
        p.sequence(rows)
        body=row["msg"]["body"]
        if host:
            for k,x in (("pending",body["request"]),("proof",body["grant"])):
                expected.add(file(i,k))
                need(read(d,file(i,k))==encode(x),"host record changed")
        if i in (0,3):
            for n,role in uid_names(p,i).items():
                expected.add(n)
                need(read(d,n)==encode(uid_record(p,i,body["request"],role)),"UID changed")
    need(names(d)==expected,"incomplete or foreign ledger")
    return rows


def claim(d,p,i,req):
    if i in (0,3):
        for n,role in uid_names(p,i).items():
            put(d,n,uid_record(p,i,req,role))


def mono():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME)


def clock():
    return int(time.time())


class Receiver:
    def __init__(self,p,sk,path,boot,guard,invocation=None,deadline=None):
        need(public(sk)==p.trust["vm"] and token(boot,32),"VM identity")
        need(p.test or os.getuid()==os.geteuid()==0,"root ledger required")
        self.deadline=deadline
        self.p,self.sk,self.path,self.boot,self.guard,self.inv=p,sk,path,boot,guard,invocation

    def handle(self,packet,callback):
        p=self.p
        with locked(self.path) as d:
            if "query" in packet:
                q=packet["query"]
                need(set(q)=={"nonce","trust"} and token(q["nonce"]) and q["trust"]==h(p.trust),"query")
                info=snapshot(d)
                try:
                    rows=inspect(d,p,False)
                except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError):
                    rows=None
                return sign(self.sk,"inventory",dict(query=q,info=info,boot=self.boot,rows=rows))
            need(set(packet)=={"request"},"packet")
            req=packet["request"]
            rows=inspect(d,p,False)
            i=len(rows)
            need(i<len(STEPS) and (self.inv is not None)==(i in (1,4)),"wrong endpoint")
            prior,last=p.sequence(rows)
            a=p.check(i,prior,last,req)
            p.fresh(a["created"],clock())
            def timely():
                tick=mono()
                utc=clock()
                p.fresh(a["created"],utc)
                if self.deadline is not None:
                    need(tick<self.deadline,"receiver time exhausted")
                if i in (1,4):
                    p.fresh(last["request"]["msg"]["body"]["created"],utc)
                    old=last["challenge"]["msg"]["body"]
                    need(old["boot"]==self.boot and 0<=tick-old["mono"]<p.plan["ttl_s"]*NS,"reservation age")
                if now is not None:
                    need(0<=tick-now<p.plan["challenge_s"]*NS,"late proof or commit")
            now=None
            self.guard(i)
            timely()
            now=mono()
            c=sign(self.sk,"challenge",dict(request=h(req),nonce=secrets.token_hex(32),
                        boot=self.boot,invocation=self.inv,mono=now))
            p.check(i,prior,last,req,c)
            grant=callback(c)
            p.check(i,prior,last,req,c,grant)
            timely()
            self.guard(i)
            need(inspect(d,p,False)==rows,"changed ledger")
            timely()
            claim(d,p,i,req)
            row=sign(self.sk,"committed",dict(request=req,challenge=c,grant=grant,status="HOLD"))
            timely()
            put(d,file(i,"done"),row)
            need(inspect(d,p,False)==rows+[row],"commit reread")
            timely()
        timely()
        return row



class Host:
    def __init__(self,p,sk,path,guard,deadline=None):
        self.deadline=deadline
        self.started=mono()
        need(os.getuid()==os.geteuid()!=0 and public(sk)==p.trust["host"],"host credentials")
        self.p,self.sk,self.path,self.guard=p,sk,path,guard

    def issue(self,step,exchange,expected_inv=None,continuation=None):
        p=self.p
        with locked(self.path) as d:
            rows=inspect(d,p,True)
            i=len(rows)
            need(i<len(STEPS) and step==STEPS[i],"step already consumed or out of order")
            need(token(expected_inv,32) if i in (1,4) else expected_inv is None,"expected invocation")
            prior,last=p.sequence(rows)
            # A durable done file is not proof the preceding operation returned.
            if i:
                need(token(continuation) and h(continuation)==last["request"]["msg"]["body"]["nonce"],
                     "no external acknowledgement")
            else:
                need(continuation is None,"unexpected acknowledgement")
            ticket=secrets.token_hex(32)
            a=dict(subject=p.subject(i,prior),created=clock(),nonce=h(ticket))
            req=sign(self.sk,"request",a)
            p.check(i,prior,last,req)
            def timely():
                utc=clock()
                p.fresh(a["created"],utc)
                if i in (1,4):
                    p.fresh(last["request"]["msg"]["body"]["created"],utc)
                tick=mono()
                need(0<=tick-self.started<p.plan["ttl_s"]*NS,"session lifetime")
                if self.deadline is not None:
                    need(tick<self.deadline,"host time exhausted")
            timely()
            self.guard(i)
            timely()
            put(d,file(i,"pending"),req)
            claim(d,p,i,req)
            timely()
            issued=[]
            def respond(challenge):
                need(not issued,"one response per intent")
                c=p.check(i,prior,last,req,challenge)
                need(c["invocation"]==expected_inv,"wrong invocation")
                self.guard(i)
                timely()
                decision="SYNTHETIC_REVIEW_ONLY" if i==2 else "LEDGER_ONLY"
                grant=sign(self.sk,"grant",dict(challenge=h(challenge),request=h(req),decision=decision))
                put(d,file(i,"proof"),grant)
                timely()
                issued.append((challenge,grant))
                return grant
            row=exchange(dict(request=req),respond)
            timely()
            body=p.verify(i,prior,last,row)
            need(issued==[(body["challenge"],body["grant"])] and body["request"]==req,"response mismatch")
            timely()
            put(d,file(i,"done"),row)
            need(inspect(d,p,True)==rows+[row],"host verification")
            timely()
        timely()
        return dict(step=step,receipt=h(row),executionAllowed=False,decision="HOLD"),ticket

    def compare(self,exchange):
        p=self.p
        with locked(self.path) as d:
            q=dict(nonce=secrets.token_hex(32),trust=h(p.trust))
            info=snapshot(d)
            data=opened(p.trust["vm"],"inventory",exchange(dict(query=q),None))
            need(data["query"]==q and token(data["boot"],32),"stale inventory")
            answer=dict(host=info,vm=data["info"],alignment="UNKNOWN",decision="HOLD",
                        executionAllowed=False,boot=data["boot"],ack="UNKNOWN")
            try:
                rows=inspect(d,p,True)
                other=data["rows"]
                if other is None:
                    return answer
                p.sequence(other)
                if encode(rows)!=encode(other):
                    answer["alignment"]="MISMATCH"
                    return answer
                answer.update(alignment="MATCH",steps=STEPS[:len(rows)],head=p.sequence(rows)[0])
            except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError):
                pass
            return answer

