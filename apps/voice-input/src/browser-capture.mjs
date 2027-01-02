/* global AudioContext, AudioWorkletNode, navigator */
/** Open only from VoiceInput's consent-gated capture port. Requires a secure browser context. */
export async function openBrowserPcmDevice(accept, lost, signal) {
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    video: false,
    audio: { channelCount: { exact: 1 } },
  });
  const tracks = stream.getTracks();
  let context;
  let source;
  let tap;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    for (const track of tracks) {
      track.removeEventListener("ended", lost);
      track.stop();
    }
    source?.disconnect();
    if (tap) {
      tap.disconnect();
      tap.port.onmessage = null;
      tap.port.close();
    }
    if (context) void context.close().catch(() => undefined);
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    if (tracks.length !== 1 || tracks[0].getSettings().channelCount !== 1)
      throw new Error("unsupported_capture_format");
    tracks[0].addEventListener("ended", lost, { once: true });
    context = new AudioContext({ sampleRate: 16000 });
    if (context.sampleRate !== 16000) throw new Error("unsupported_capture_format");
    await context.audioWorklet.addModule(new URL("./pcm-worklet.mjs", import.meta.url));
    signal.throwIfAborted();
    if (closed || tracks[0].readyState !== "live") throw new Error("capture_ended");
    tap = new AudioWorkletNode(context, "artist-pcm", {
      channelCount: 1,
      channelCountMode: "explicit",
      outputChannelCount: [1],
    });
    tap.port.onmessage = ({ data }) => {
      if (data === "overrun") lost();
      else if (data instanceof Float32Array) {
        accept(data);
        if (!closed) tap.port.postMessage("received");
      }
    };
    tap.onprocessorerror = lost;
    source = context.createMediaStreamSource(stream);
    // The processor emits no audio. The connected silent output keeps the graph scheduled.
    source.connect(tap).connect(context.destination);
    await context.resume();
    signal.throwIfAborted();
    return { sampleRate: context.sampleRate, channels: 1, close };
  } catch (error) {
    close();
    throw error;
  }
}
