"""Local fixture-only protocol and public entry guard tests."""
import copy
import configparser
import json
import os
from pathlib import Path
import secrets
import tempfile
import unittest
from unittest.mock import patch
import protocol as p
import host_entry_review as host
import vm_entry_review as vm
from timing import Budget, Observation


def plan():
    return dict(ttl_s=120,challenge_s=4,limits_s=dict(prepare=90,outer=30,dispatch=2,
      recovery=25,grace=2,guard=1,release=5,manager=12,exit=19,observer=18,
      consume=3,stop=8,stop_reply=9,empty=21,save=23),
      trials=[dict(id="1"*32,case="P-N",target=61041,observer=61042),
              dict(id="2"*32,case="P-T",target=61043,observer=61044)])


class Ledger(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.h=self.root/"host"
        self.v=self.root/"vm"
        self.h.mkdir(mode=0o700)
        self.v.mkdir(mode=0o700)
        self.hostkey=p.Ed25519PrivateKey.generate()
        self.vmkey=p.Ed25519PrivateKey.generate()
        self.data=p.encode(plan())
        self.override=patch.object(p,"PLAN",p.digest(self.data))
        self.override.start()
        self.addCleanup(self.override.stop)
        self.trust=dict(host=p.public(self.hostkey),vm=p.public(self.vmkey),
            profile=p.TEST,epoch=secrets.token_hex(32),release=secrets.token_hex(32),
            machine=secrets.token_hex(32),expires=p.clock()+120)
        self.policy=p.Policy(self.data,self.trust)
        self.sender=p.Host(self.policy,self.hostkey,self.h,lambda i:None)
        self.receiver=p.Receiver(self.policy,self.vmkey,self.v,"a"*32,lambda i:None)

    def test_reservation_and_consumption_match_without_ack(self):
        reserved,secret=self.sender.issue("reserve-n",self.receiver.handle)
        self.receiver.inv="b"*32
        entered,_=self.sender.issue("enter-n",self.receiver.handle,self.receiver.inv,secret)
        state=self.sender.compare(self.receiver.handle)
        self.assertEqual(state["alignment"],"MATCH")
        self.assertEqual(state["ack"],"UNKNOWN")
        self.assertEqual(entered["decision"],"HOLD")
        self.assertFalse(entered["executionAllowed"])
        with self.assertRaises(p.Hold):
            self.sender.issue("enter-n",self.receiver.handle,self.receiver.inv,secret)

    def test_lost_response_after_consumption_does_not_authorize_next(self):
        _,secret=self.sender.issue("reserve-n",self.receiver.handle)
        self.receiver.inv="b"*32
        def lost(packet,answer):
            self.receiver.handle(packet,answer)
            raise BrokenPipeError
        with self.assertRaises(BrokenPipeError):
            self.sender.issue("enter-n",lost,self.receiver.inv,secret)
        self.assertTrue((self.v/p.file(1,"done")).exists())
        before={str(q):q.read_bytes() for root in (self.h,self.v) for q in root.iterdir()}
        state=self.sender.compare(self.receiver.handle)
        self.assertEqual((state["decision"],state["ack"],state["alignment"]),("HOLD","UNKNOWN","UNKNOWN"))
        with self.assertRaises(p.Hold):
            self.sender.issue("enter-n",self.receiver.handle,self.receiver.inv,secret)
        self.assertEqual(before,{str(q):q.read_bytes() for root in (self.h,self.v) for q in root.iterdir()})

    def test_partial_or_changed_record_is_unknown(self):
        self.sender.issue("reserve-n",self.receiver.handle)
        record=self.v/p.file(0,"done")
        record.write_bytes(b'{"partial":')
        state=self.sender.compare(self.receiver.handle)
        self.assertEqual((state["alignment"],state["ack"]),("UNKNOWN","UNKNOWN"))

    def test_signature_and_bound_message(self):
        original=p.sign(self.vmkey,"timing",dict(receipt="a"*64,decision="HOLD",executionAllowed=False))
        self.assertEqual(p.opened(self.trust["vm"],"timing",original)["receipt"],"a"*64)
        forged=copy.deepcopy(original)
        forged["msg"]["body"]["receipt"]="b"*64
        with self.assertRaises(p.Hold):
            p.opened(self.trust["vm"],"timing",forged)

    def test_public_entry_points_refuse_execution(self):
        for callback in (lambda:host.host_main(["session-n"]),
                         lambda:vm.cli(["relay"]),
                         lambda:vm.material(),
                         lambda:vm.relay(None,None,None,None),
                         lambda:vm.entry(None,None,None,None)):
            with self.assertRaises(p.Hold):
                callback()
        with self.assertRaises(p.Hold):
            with host.connection("relay",p.mono()+p.NS):
                self.fail("public transport was enabled")

    def test_disabled_examples_have_no_operational_command(self):
        directory=Path(__file__).resolve().parent
        for example in directory.glob("*.service.example"):
            config=configparser.ConfigParser(interpolation=None)
            config.read(example)
            self.assertEqual(config["Unit"]["RefuseManualStart"],"yes")
            self.assertEqual(config["Service"]["ExecStart"],"/usr/bin/false")
            self.assertEqual(config["Service"]["CapabilityBoundingSet"],"")
        example=json.loads((directory/"example-plan.json").read_bytes())
        self.assertIs(example["executionAllowed"],False)
        self.assertEqual(example["decision"],"HOLD")
        self.assertEqual(example["connection"],"NOT_CONFIGURED")

    def test_model_stop_requires_identified_target(self):
        timing=Budget(plan(),100*p.NS,101*p.NS,102*p.NS)
        obs=Observation(timing,plan()["trials"][1],"a"*64,103*p.NS)
        obs.baseline(104*p.NS,target_start=103*p.NS+1,observer_start=103*p.NS+2)
        obs.release(105*p.NS)
        obs.released(105*p.NS+1)
        with self.assertRaises(p.Hold):
            obs.stop(110*p.NS,False)
        self.assertEqual(obs.summary()["stop"],"NOT_SENT")

    def test_model_interruption_before_release_cannot_authorize_release(self):
        timing=Budget(plan(),100*p.NS,101*p.NS,102*p.NS)
        obs=Observation(timing,plan()["trials"][0],"a"*64,103*p.NS)
        obs.baseline(104*p.NS,target_start=103*p.NS+1,observer_start=103*p.NS+2)
        self.assertEqual(obs.interrupted(),"DO_NOT_RELEASE_KEEP_WATCH")
        with self.assertRaises(p.Hold):
            obs.release(105*p.NS)
        self.assertEqual(obs.summary()["release"],"NOT_SENT")

    def test_model_observation_gaps_and_readback_mismatch_are_incomplete(self):
        timing=Budget(plan(),100*p.NS,101*p.NS,102*p.NS)
        obs=Observation(timing,plan()["trials"][1],"a"*64,103*p.NS)
        obs.baseline(104*p.NS,target_start=103*p.NS+1,observer_start=103*p.NS+2)
        obs.release(105*p.NS)
        obs.released(105*p.NS+1)
        obs.stop(110*p.NS,True)
        obs.reply(110*p.NS+1,True)
        obs.exited(110*p.NS+2)
        obs.empty(110*p.NS+3,False)
        obs.saved(110*p.NS+4)
        obs.reread(110*p.NS+5,False)
        result=obs.summary()
        self.assertEqual(result["stop"],"ACCEPTED")
        self.assertEqual(result["exit"],"OBSERVED")
        self.assertEqual(result["empty"],"UNKNOWN")
        self.assertEqual(result["readback"],"MISMATCH")
        self.assertEqual(result["timing"],"INCOMPLETE")
        self.assertEqual(result["decision"],"HOLD")


if __name__=="__main__":
    unittest.main()
