"""Half-open budgets. All values here are local CLOCK_BOOTTIME integer nanoseconds."""
import time
from protocol import need, Hold, NS, mono, token, h


def ns(value):
    need(type(value) is int and value>=0,"non-integer or negative time")
    return value


def activation_us(value,before,monotonic,after):
    """Lower bound for BOOTTIME at ExecMainStartTimestampMonotonic, in microseconds."""
    need(0<ns(value)*1000<=ns(monotonic) and 0<=ns(after)-ns(before)<=2_000_000,
         "unknown epoch or slow sample")
    start=before-(monotonic-value*1000)
    need(start>0,"bad conversion")
    return start


def sample_clocks():
    b=mono()
    m=time.monotonic_ns()
    end=mono()
    need(0<=end-b<=2_000_000,"clock pair uncertain")
    return b,m,end


class Budget:
    def __init__(self,plan,begin,outer=None,activation=None):
        self.plan=plan
        self.lim=plan["limits_s"]
        self.begin=ns(begin)
        self.total=begin+plan["ttl_s"]*NS
        self.prep=begin+self.lim["prepare"]*NS
        self.outer=self.unit=None
        self.last=self.begin
        k=self.lim
        need(k["prepare"]+k["outer"]<=plan["ttl_s"] and
             k["dispatch"]+k["recovery"]+k["grace"]+k["guard"]<=k["outer"] and
             k["release"]+k["manager"]+k["grace"]<=k["exit"] and
             k["release"]+k["observer"]+k["grace"]<=k["recovery"] and
             k["consume"]<k["release"]<k["stop"]<k["stop_reply"]<k["manager"]<
             k["exit"]<k["empty"]<k["save"]<k["recovery"],"incoherent budgets")
        if outer is not None:
            self.arm(outer)
        if activation is not None:
            self.activate(activation)

    def mark(self,t):
        need(ns(t)>=self.last,"clock reversed")
        self.last=t

    def arm(self,t):
        self.mark(t)
        need(self.outer is None and t<self.prep,"late or repeated arming")
        self.outer=t
        self.end=min(self.total,t+self.lim["outer"]*NS)
        self.dispatch=t+self.lim["dispatch"]*NS

    def activate(self,t):
        self.mark(t)
        need(self.outer is not None and self.unit is None and self.outer<=t<self.dispatch,
             "late or repeated activation")
        need(t+(self.lim["recovery"]+self.lim["grace"])*NS<self.end,"no cleanup reserve")
        self.unit=t

    def at(self,key):
        need(self.unit is not None,"unit not observed")
        return min(self.end,self.unit+self.lim[key]*NS)

    def before(self,key,t):
        self.mark(t)
        need(t<self.at(key),"deadline "+key)

    def report(self):
        return dict(clock="CLOCK_BOOTTIME_NS",origin=self.begin,outer=self.outer,
                    unit=self.unit,end=self.end,limits={k:self.at(k) for k in
                    ("consume","release","stop","stop_reply","exit","empty","save","recovery")})


class Observation:
    """Timing contract for an existing recovery adapter. No launch or signal capability.
    Validating a timestamp never establishes that the physical operation took place.
    """
    def __init__(self,budget,trial,receipt,consumed):
        need(trial in budget.plan["trials"] and token(receipt),"wrong trial or receipt")
        budget.before("consume",consumed)
        self.b,self.trial=budget,trial
        self.events={"consumed":consumed}
        self.receipt=receipt
        self.uncertain=False
        self.result=dict(release="NOT_SENT",stop="NOT_SENT",exit="UNKNOWN",empty="UNKNOWN",
                         save="UNKNOWN",readback="UNKNOWN",decision="HOLD",executionAllowed=False)

    def check(self,name,t):
        self.b.mark(t)
        need(name not in self.events,"duplicate transition")
        self.events[name]=t

    def baseline(self,t,*,target_start=None,observer_start=None):
        need(not self.uncertain and "save" not in self.events,"capture ended")
        if target_start is not None and observer_start is not None:
            self.b.mark(target_start)
            self.b.mark(observer_start)
            need(self.b.unit<=target_start<=observer_start<=t,"misordered activation")
            self.events.update(target_start=target_start,observer_start=observer_start)
        else:
            self.uncertain=True
        self.b.before("release",t)
        self.check("baseline",t)

    def release(self,t):
        need("baseline" in self.events and not self.uncertain and "save" not in self.events,
             "unobserved, saved or interrupted")
        self.b.before("release",t)
        self.check("release",t)
        self.result["release"]="UNKNOWN"  # may already have reached the peer

    def released(self,t):
        need("release" in self.events and not {"save","exit","empty","stop"}.intersection(self.events),
             "no live request")
        self.b.before("release",t)
        self.check("released",t)
        self.result["release"]="OBSERVED"

    def stop(self,t,identity):
        need("release" in self.events and not {"exit","empty","save"}.intersection(self.events) and identity is True,
             "no identified running target")
        self.b.before("stop_reply",t)
        need(t>=self.b.at("stop"),"early stop")
        self.check("stop",t)
        self.result["stop"]="UNKNOWN"

    def reply(self,t,accepted):
        need("stop" in self.events and "save" not in self.events and type(accepted) is bool,"missing request")
        self.check("reply",t)
        self.result["stop"]="ACCEPTED" if accepted else "REJECTED"
        self.result["stop_time"]="IN_WINDOW" if t<self.b.at("stop_reply") else "LATE"

    def exited(self,t):
        need("release" in self.events and "save" not in self.events,"not released")
        self.check("exit",t)
        self.result["exit"]="OBSERVED" if t<self.b.at("exit") else "LATE"

    def empty(self,t,continuous):
        need("baseline" in self.events and "release" in self.events and "save" not in self.events,"no baseline")
        self.check("empty",t)
        until=min(self.b.at("empty"),self.events["observer_start"]+self.b.lim["observer"]*NS)
        self.result["empty"]="OBSERVED" if continuous is True and t<until else "UNKNOWN"

    def saved(self,t):
        if not {"exit","empty"}<=self.events.keys():
            self.uncertain=True
        self.check("save",t)
        self.result["save"]="OBSERVED" if t<self.b.at("save") else "LATE"

    def reread(self,t,matches):
        need("save" in self.events,"not saved")
        self.check("readback",t)
        self.result["readback"]=("OBSERVED" if matches is True and t<self.b.at("save")
                                 else "MISMATCH" if matches is False else "UNKNOWN")

    def interrupted(self):
        self.uncertain=True
        return ("CONTINUE_SCOPED_RECOVERY" if "release" in self.events
                else "DO_NOT_RELEASE_KEEP_WATCH")

    def summary(self):
        r=self.result.copy()
        e=self.events
        natural=self.trial["case"]=="P-N"
        cause=("exit" in e and e["exit"]<self.b.at("stop") and "stop" not in e and e["exit"]-e.get("release",e["exit"])>=self.trial["duration_ms"]*1_000_000 if natural else
               r["stop"]=="ACCEPTED" and r.get("stop_time")=="IN_WINDOW" and
               e["reply"]<=e.get("exit",-1)<self.events.get("target_start",0)+self.b.lim["manager"]*NS and e.get("empty",-1)>=e["stop"])
        ok=not self.uncertain and cause and all(r[k]=="OBSERVED" for k in
                ("release","exit","empty","save","readback")) and (
                max(e["exit"],e["empty"])<=e["save"] and
                e["released"]<=min(e["exit"],e["empty"]))
        r.update(timing="CONSISTENT" if ok else "INCOMPLETE",trial=self.trial["id"],
                 receipt=self.receipt,events=dict(e),budget=self.b.report())
        return r
