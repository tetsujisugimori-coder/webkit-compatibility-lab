"""Bounded canonical-JSON frames for a single session."""
import os
import select
import time
from protocol import MAX, encode,decode,need,mono,NS


class Wire:
    def __init__(self,reader=0,writer=1,seconds=10,*,end=None):
        self.r,self.w=reader,writer
        self.buffer=bytearray()
        self.end=mono()+int(seconds*NS) if end is None else end
        for fd in {reader,writer}:
            os.set_blocking(fd,False)

    def send(self,x):
        data=encode(x)
        need(len(data)<=MAX,"oversized message")
        while data:
            left=(self.end-mono())/NS
            need(left>0 and select.select([],[self.w],[],left)[1],"send deadline")
            need(mono()<self.end,"late write")
            try:
                count=os.write(self.w,data[:4096])
            except BlockingIOError:
                continue
            need(count>0,"write stalled")
            data=data[count:]
            need(mono()<self.end,"late write")

    def get(self):
        while b"\n" not in self.buffer:
            need(len(self.buffer)<MAX,"oversized frame")
            left=(self.end-mono())/NS
            need(left>0 and select.select([self.r],[],[],left)[0],"frame deadline")
            try:
                part=os.read(self.r,min(4096,MAX-len(self.buffer)))
            except BlockingIOError:
                continue
            need(part,"incomplete channel")
            self.buffer.extend(part)
        first,_,rest=self.buffer.partition(b"\n")
        self.buffer=rest
        value=decode(bytes(first)+b"\n")
        need(mono()<self.end,"late frame")
        return value

    def exchange(self,packet,answer):
        self.send(packet)
        if answer is not None:
            self.send(answer(self.get()))
        return self.get()


def serve(receiver,wire):
    packet=wire.get()
    def ask(challenge):
        wire.send(challenge)
        return wire.get()
    wire.send(receiver.handle(packet,ask))
