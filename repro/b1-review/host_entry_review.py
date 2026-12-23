"""Owner-side client. Requires preinstalled, separately approved root transport."""
from protocol import *
from wire import Wire
from arming import authorize,verify_bound
from timing import Budget
import subprocess
import sys

HERE=Path(__file__).absolute().parent
HOME=Path.home()
STATE=Path("/nonexistent/b1-public-example/state")
VM="/nonexistent/b1-public-example/gate.py"


@contextmanager
def connection(cmd,deadline):
    need(False,"PUBLIC REVIEW COPY: transport disabled")
    need(cmd in ("exchange","relay","inspect"),"endpoint")
    need(mono()<deadline,"no SSH time")
    ssh=["/usr/bin/ssh","-T","-F","/dev/null","-o","BatchMode=yes","-o","ConnectTimeout=4",
         "-o","StrictHostKeyChecking=yes","-o","UpdateHostKeys=no","-o","ForwardAgent=no",
         "-o","ClearAllForwardings=yes","-o","IdentitiesOnly=yes","-o","ControlMaster=no",
         "-i",str(Path("/nonexistent/b1-public-example/credential")),"-p","1","example.invalid",
         "/usr/bin/sudo","-n","--","/usr/bin/python3.12","-I","-B",VM,cmd]
    with subprocess.Popen(ssh,stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0) as child:
        try:
            wire=Wire(child.stdout.fileno(),child.stdin.fileno(),end=deadline)
            yield wire
            child.stdin.close()
            left=(wire.end-mono())/NS
            need(left>0 and child.wait(timeout=min(3,left))==0 and mono()<wire.end
                 and not wire.buffer and child.stdout.read(1)==b"","incomplete SSH response")
        finally:
            if child.poll() is None:
                child.kill()

def host_main(args):
    need(False,"PUBLIC REVIEW COPY: execution disabled")
    need(os.geteuid()==os.getuid()!=0,"non-root host")
    d=directory(STATE,os.getuid())
    try:
        trust=decode(read(d,"trust.json"))
        sk=Ed25519PrivateKey.from_private_bytes(bytes.fromhex(decode(read(d,"key.json"))))
        policy=Policy((HERE/"policy.json").read_bytes(),trust)
        need(not policy.test,"test profile")
        def check(i):
            need(i in (0,1) and names(d)=={"key.json","trust.json","ledger"} and
                 read(d,"trust.json")==encode(trust) and
                 read(d,"key.json")==encode(sk.private_bytes_raw().hex()),"revoked or changed key")
            manifest=(HERE/"release.json").read_bytes()
            need(digest(manifest)==trust["release"],"wrong release")
            for name,v in decode(manifest).items():
                need(Path(name).name==name and digest((HERE/name).read_bytes())==v,"bundle changed")
        host=Host(policy,sk,STATE/"ledger",check)
        budget=Budget(policy.plan,host.started)
        if args==["inspect"]:
            with connection("inspect",mono()+12*NS) as channel:
                return host.compare(channel.exchange)
        need(args==["session-n"],"unauthorized operation")
        check(0)
        host.deadline=min(budget.prep,mono()+12*NS)
        with connection("exchange",host.deadline) as channel:
            confirmed,secret=host.issue("reserve-n",channel.exchange)
        print(encode(confirmed).decode(),end="",flush=True)
        # No terminal input or separate SSH setup after the outer clock starts.
        ready=min(budget.prep,mono()+policy.plan["limits_s"]["relay_prepare"]*NS)
        with connection("relay",ready) as channel:
            hello=channel.get()
            with locked(STATE/"ledger") as local:
                rows=inspect(local,policy,True)
                proof=authorize(host,rows,hello,secret,budget)
            need(mono()<ready,"relay preparation expired")
            host.deadline=budget.outer+(budget.lim["dispatch"]+budget.lim["consume"])*NS
            channel.end=min(host.deadline,budget.end)
            channel.send(proof)
            activation=channel.get()
            inv=verify_bound(policy,hello,proof,activation)
            result,_=host.issue("enter-n",channel.exchange,inv,secret)
            channel.end=budget.end
            envelope=channel.get()
            saved=opened(trust["vm"],"timing",envelope)
            need(saved["receipt"]==result["receipt"] and saved["inv"]==inv and
                 saved["decision"]=="HOLD" and saved["executionAllowed"] is False,"wrong result")
            result["timing"]=envelope
        need(mono()<budget.end,"outer timeout")
        return result
    finally:
        os.close(d)


if __name__=="__main__":
    try:
        print(encode(host_main(sys.argv[1:])).decode(),end="")
    except Exception as e:
        print("HOLD UNKNOWN",type(e).__name__,file=sys.stderr)
        raise SystemExit(78)
