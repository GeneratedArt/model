from contextlib import contextmanager
from dataclasses import replace

from media_port import Admission, MockTensor, Refused, digest, run, wire


def job(mode="direct-image", size=32) -> dict:
    frames = 1 if mode == "direct-image" else 8
    return dict(version=1, mode=mode, brief=digest(b"original tide brief"), prompt=digest(b"shape movement"),
        rights=digest(b"synthetic fixture only"), negatives=["no-red"], shot=None if frames == 1 else digest(b"track-left"),
        width=size, height=size, frames=frames, fps=[1,1] if frames==1 else [30000,1001], seed=27, control=None,
        recipe=dict(family="mock-tensor-v1",components={key:digest(key.encode()) for key in ["model","encoder","denoiser","decoder","tokenizer"]},
            library=digest(b"stdlib"),sampler="euler-fixed",steps=4,guidance_milli=2500,precision="fp32",device="fixture-cpu"),
        limits=dict(peak_bytes=size*size*12,working_bytes=size*size*3*frames,milliseconds=5000))


class Harness:
    def __init__(self, path):
        self.path=path
        self.leases=0
        self.reads=0
        self.data=b""
        self.clock=0
        self.cancel=False
        self.deny=False
        self.proof_change={}

    @contextmanager
    def reserve(self, request):
        if self.deny:
            raise Refused("capacity_denied")
        self.leases+=1
        try:
            yield
        finally:
            self.leases-=1

    def control(self, input_):
        self.reads+=1
        return self.data

    def approval(self, request):
        current=Admission(request.identity,dict(request.recipe.components)["model"],request.recipe.library,request.recipe.device,
            request.rights,request.mode,99,True,digest(b"fixture supervisor"),request.inputs)
        return replace(current,**self.proof_change)

    def invoke(self, request, worker=None):
        return run(request,root=self.path,reserve=self.reserve,read_control=self.control,admit=self.approval,
            worker=MockTensor() if worker is None else worker, now=lambda:self.clock,cancelled=lambda:self.cancel)


def control_for(payload: bytes, role: str, size: int, format: str) -> dict:
    return {"role":role,"width":size,"height":size,"format":format,"artifact":digest(payload),"rights":digest(b"original control")}
