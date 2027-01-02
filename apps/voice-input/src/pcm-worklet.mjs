/* global AudioWorkletProcessor, registerProcessor */
class ArtistPcm extends AudioWorkletProcessor {
  #pending = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data === "received" && this.#pending > 0) this.#pending--;
    };
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (input?.length) {
      // Cap PCM queued across threads. Terminate rather than silently dropping a speech segment.
      if (this.#pending === 64) {
        this.port.postMessage("overrun");
        return false;
      }
      this.#pending++;
      const owned = input.slice();
      this.port.postMessage(owned, [owned.buffer]);
    }
    return true;
  }
}

registerProcessor("artist-pcm", ArtistPcm);
