import type { Score } from "./score.ts";

interface Param {
  setValueAtTime(value: number, when: number): void;
  linearRampToValueAtTime(value: number, when: number): void;
  cancelScheduledValues(when: number): void;
}
interface AudioNode {
  connect(target: AudioNode): void;
}
interface OfflineContext {
  readonly destination: AudioNode;
  createOscillator(): AudioNode & {
    type: string;
    frequency: Param;
    start(at: number): void;
    stop(at: number): void;
  };
  createGain(): AudioNode & { gain: Param };
  createStereoPanner(): AudioNode & { pan: Param };
  startRendering(): Promise<{
    length: number;
    numberOfChannels: number;
    sampleRate: number;
    getChannelData(ch: number): Float32Array;
  }>;
}

/** Serialize only this fixed reference function into the offline browser test. */
export async function renderOffline(score: Score) {
  const Audio = (
    globalThis as unknown as {
      OfflineAudioContext: new (
        channels: number,
        length: number,
        sampleRate: number,
      ) => OfflineContext;
    }
  ).OfflineAudioContext;
  const context = new Audio(2, score.frames, score.sampleRate);
  const oscillator = context.createOscillator(),
    envelope = context.createGain(),
    pan = context.createStereoPanner();
  const gate = context.createGain();
  oscillator.type = "sine";
  oscillator.connect(envelope);
  envelope.connect(pan);
  pan.connect(gate);
  gate.connect(context.destination);
  oscillator.frequency.setValueAtTime(score.initial.frequency, 0);
  envelope.gain.setValueAtTime(score.initial.gain / 1000, 0);
  pan.pan.setValueAtTime(score.initial.pan / 1000, 0);
  gate.gain.setValueAtTime(score.mute ? 0 : 1, 0);
  const end = score.frames / score.sampleRate;
  if (!score.mute) {
    gate.gain.setValueAtTime(1, end - 128 / score.sampleRate);
    gate.gain.linearRampToValueAtTime(0, end - 1 / score.sampleRate);
  }
  const sweeps = {
    frequency: { start: 0, end: 0, from: score.initial.frequency, to: score.initial.frequency },
    gain: { start: 0, end: 0, from: score.initial.gain / 1000, to: score.initial.gain / 1000 },
    pan: { start: 0, end: 0, from: score.initial.pan / 1000, to: score.initial.pan / 1000 },
  };
  for (const cue of score.cues) {
    const control = cue.control;
    if (control !== "frequency" && control !== "gain" && control !== "pan") continue;
    const param =
      control === "frequency" ? oscillator.frequency : control === "gain" ? envelope.gain : pan.pan;
    const time = cue.sample / score.sampleRate;
    const value = cue.value / (control === "frequency" ? 1 : 1000);
    const prior = sweeps[control];
    let from = prior.to;
    if (cue.sample < prior.end) {
      from =
        prior.from +
        ((prior.to - prior.from) * (cue.sample - prior.start)) / (prior.end - prior.start);
      param.cancelScheduledValues(time);
      param.linearRampToValueAtTime(from, time);
    } else {
      param.setValueAtTime(from, time);
    }
    if (cue.rampSamples > 0)
      param.linearRampToValueAtTime(value, time + cue.rampSamples / score.sampleRate);
    else param.setValueAtTime(value, time);
    sweeps[control] = { start: cue.sample, end: cue.sample + cue.rampSamples, from, to: value };
  }
  oscillator.start(0);
  oscillator.stop(end);
  const result = await context.startRendering();
  let first = -1;
  let finite = true;
  const peak = [0, 0],
    energy = [0, 0];
  const windows: [number[], number[]] = [[], []];
  const afterPan = [0, 0];
  for (const ch of [0, 1] as const) {
    const pcm = result.getChannelData(ch);
    for (const [at, value] of pcm.entries()) {
      if (!Number.isFinite(value)) finite = false;
      if (Math.abs(value) > 1e-6 && (first === -1 || at < first)) first = at;
      peak[ch] = Math.max(peak[ch] ?? 0, Math.abs(value));
      if (at >= 4800 && at < 9600) {
        energy[ch] = (energy[ch] ?? 0) + value * value;
        windows[ch].push(value);
      }
      if (at >= 30000 && at < 34000) afterPan[ch] = (afterPan[ch] ?? 0) + value * value;
    }
  }
  return {
    frames: result.length,
    channels: result.numberOfChannels,
    sampleRate: result.sampleRate,
    first,
    finite,
    peak,
    energy,
    afterPan,
    windows,
  };
}
