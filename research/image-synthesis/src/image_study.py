"""Separate direct-image research entry point. Production routing stays opt-in."""

from media_port import Request, parse


def image_request(data: bytes) -> Request:
    return parse(data,mode_set={"direct-image"})


CANDIDATE = {
    "family": "local-diffusion-v1",
    "method": "direct-image",
    "enabled": False,
    "worker_contract": "native-worker-local-v1",
    "condition_formats": ("gray8",),
    "required_components": ("model", "encoder", "tokenizer", "denoiser", "decoder", "library"),
    "configuration": "local operator pins every file and revision before admission",
}


def compare_image(*, request: Request, observed: bytes, reference: bytes, intended_counts: dict,
                  captured_counts: dict, editable_layers: int | None, background: tuple[int,int,int],
                  evidence_class: str) -> dict:
    if request.mode!="direct-image" or len(observed)!=request.output_bytes or len(reference)!=len(observed) or evidence_class not in ("synthetic","observed"):
        raise ValueError("invalid_image_observation")
    if len(background)!=3 or any(type(value) is not int or not 0<=value<=255 for value in background):
        raise ValueError("invalid_background")
    source_error=sum(abs(a-b) for a,b in zip(observed,reference,strict=True))/(len(observed)*255)
    blank=all(observed[i:i+3]==bytes(background) for i in range(0,len(observed),3))
    stride=request.width*3
    seam=sum(abs(a-b) for row in range(request.height)
             for a,b in zip(observed[row*stride:row*stride+3],observed[(row+1)*stride-3:(row+1)*stride],strict=True))
    return {
        "evidence_class":evidence_class, "normalized_reference_delta":source_error,
        "subject_count_failures":tuple(sorted(key for key,n in intended_counts.items() if captured_counts.get(key)!=n)),
        "edge_seam":seam/(request.height*3*255),"blank":blank,
        "editable_layers":editable_layers,"independent_preference":None,
    }


def diffusion_worker(engine):
    """Use a prepared text-to-image pipeline only in the explicitly enabled research port."""
    from prepared_pipeline import PipelineWorker

    return PipelineWorker(engine, "local-diffusion-v1", "direct-image")
