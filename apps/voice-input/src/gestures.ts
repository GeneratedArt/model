import type { Consent, VoiceInput } from "./voice.ts";

/** A host binds these actions to dedicated, labelled controls rather than global shortcuts. */
export function recordingControls(voice: VoiceInput) {
  let held = false;
  return {
    async press(consent: Consent, repeated: boolean): Promise<void> {
      if (
        held ||
        repeated ||
        !["idle", "denied", "discarded", "accepted"].includes(voice.status().state)
      )
        return;
      held = true;
      await voice.begin(consent);
    },
    async release(): Promise<void> {
      if (!held) return;
      held = false;
      if (voice.status().state === "requested") voice.discard();
      else await voice.stop();
    },
    async toggle(consent: Consent): Promise<void> {
      if (!held) await voice.toggle(consent);
    },
    pause(): void {
      voice.togglePause();
    },
    discard(): void {
      held = false;
      voice.discard();
    },
  };
}
