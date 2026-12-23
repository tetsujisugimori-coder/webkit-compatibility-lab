"""Reservation-bound permission for one ledger service only; never accepts a unit argument."""
from protocol import *
from timing import Budget,Observation,sample_clocks,activation_us


def fixed_arm(p,rows,boot):
    p.sequence(rows)
    need(len(rows)==1 and token(boot,32),"one P-N reservation required")
    body=rows[0]["msg"]["body"]
    start=body["challenge"]["msg"]["body"]
    need(start["boot"]==boot,"changed boot")
    issued=body["request"]["msg"]["body"]["created"]
    p.fresh(issued,clock())
    need(0<=mono()-start["mono"]<p.plan["limits_s"]["prepare"]*NS,"late preparation")
    need(min(issued+p.plan["ttl_s"],p.trust["expires"])-clock()>p.plan["limits_s"]["outer"],
         "insufficient UTC reserve")
    return dict(trust=h(p.trust),reservation=h(rows[0]),boot=boot,
                trial=p.plan["trials"][0]["id"],scope="LEDGER_PN_ONLY",executionAllowed=False)


def announce(p,sk,rows,boot,before):
    need(token(before),"missing snapshot digest")
    subject=fixed_arm(p,rows,boot)
    a,m,b=sample_clocks()
    return sign(sk,"standby",dict(subject=subject,before=before,nonce=secrets.token_hex(32),vm_ns=b,offset=a-m))


def authorize(host,rows,hello,secret,budget):
    p=host.p
    msg=opened(p.trust["vm"],"standby",hello)
    need(token(secret) and h(secret)==rows[0]["msg"]["body"]["request"]["msg"]["body"]["nonce"],
         "missing reservation acknowledgement")
    p.sequence(rows)
    need(len(rows)==1 and token(msg["before"]) and token(msg["nonce"]) and type(msg["vm_ns"]) is int and
         type(msg["offset"]) is int,"invalid readiness")
    anchor=rows[0]["msg"]["body"]
    expected=dict(trust=h(p.trust),reservation=h(rows[0]),boot=anchor["challenge"]["msg"]["body"]["boot"],
                  trial=p.plan["trials"][0]["id"],scope="LEDGER_PN_ONLY",executionAllowed=False)
    need(msg["subject"]==expected,"wrong standby")
    host.guard(1)
    issued=anchor["request"]["msg"]["body"]["created"]
    p.fresh(issued,clock())
    need(min(issued+p.plan["ttl_s"],p.trust["expires"])-clock()>p.plan["limits_s"]["outer"],
         "insufficient authorization lifetime")
    budget.arm(mono())
    return sign(host.sk,"arm",dict(hello=h(hello),reservation=h(rows[0])))


def dispatch_budget(p,rows,boot,hello,approval):
    msg=opened(p.trust["vm"],"standby",hello)
    need(msg["subject"]==fixed_arm(p,rows,boot) and token(msg["nonce"]),"foreign activation")
    need(opened(p.trust["host"],"arm",approval)==dict(hello=h(hello),reservation=h(rows[0])),
         "unapproved activation")
    _,m,b=sample_clocks()
    need(abs(b-m-msg["offset"])<=5_000_000,"clock discontinuity")
    begin=rows[0]["msg"]["body"]["challenge"]["msg"]["body"]["mono"]
    budget=Budget(p.plan,begin,msg["vm_ns"])
    need(budget.outer<=b<budget.dispatch,"dispatch timeout")
    return budget


def checked_activation(p,rows,boot,hello,approval,inv,start_us,active_us):
    budget=dispatch_budget(p,rows,boot,hello,approval)
    need(token(inv,32),"invalid invocation")
    clocks=sample_clocks()
    budget.activate(activation_us(start_us,*clocks))
    active=activation_us(active_us,*clocks)
    need(budget.unit<=active<budget.dispatch,"late active state")
    budget.before("consume",mono())
    return budget


def verify_bound(p,hello,proof,activation):
    a=opened(p.trust["vm"],"activation",activation)
    need(set(a)=={"approval","hello","inv","unit_ns"} and a["approval"]==h(proof)
         and a["hello"]==h(hello) and token(a["inv"],32) and type(a["unit_ns"]) is int and
         0<=a["unit_ns"]-hello["msg"]["body"]["vm_ns"]<p.plan["limits_s"]["dispatch"]*NS,
         "wrong activation")
    return a["inv"]



