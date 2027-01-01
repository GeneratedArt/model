import {
  approveBrief,
  type ApprovedBrief,
  type CreativeBrief,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { previewArtisticIntent } from "../../../native/contracts/src/artist-brief/intent.ts";
import { nextQuestion, parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import {
  alternatives,
  selectDirection,
  selectionIntent,
  type Selection,
} from "../../../research/art-direction/src/direction.ts";
import type { VoiceInput } from "./voice.ts";

type DirectionId = Selection["direction"]["structure"]["id"];

/** Local review boundary. A transcript, brief, and direction each require a deliberate acceptance. */
export class VoiceConcept {
  readonly #voice: VoiceInput;
  #revision = 0;
  #brief: CreativeBrief | null = null;
  #approval: ApprovedBrief | null = null;
  #selection: Selection | null = null;

  constructor(voice: VoiceInput) {
    this.#voice = voice;
  }

  #draft(brief: CreativeBrief) {
    this.#brief = { ...brief, revision: ++this.#revision };
    this.#approval = null;
    this.#selection = null;
    return {
      intent: previewArtisticIntent(this.#brief),
      question: nextQuestion(this.#brief),
    };
  }

  previewVoice(transcriptRevision: number) {
    const draft = this.#voice.draft();
    if (draft?.revision !== transcriptRevision) throw new Error("stale_transcript");
    const text = draft.segments.map((segment) => segment.text).join(", ");
    const language = draft.segments[0]?.language;
    if (language === undefined) throw new Error("empty_transcript");
    const brief = parseBrief(text, language);
    return {
      intent: { ...previewArtisticIntent(brief), inputMode: "voice_draft" as const },
      uncertainSegments: draft.segments
        .filter(({ ambiguity }) => ambiguity !== null)
        .map(({ id }) => id),
    };
  }

  typed(text: string, language: string) {
    const brief = parseBrief(text, language);
    this.#voice.discard();
    return this.#draft(brief);
  }

  acceptTranscript(transcriptRevision: number) {
    const input = this.#voice.accept(transcriptRevision);
    return this.#draft(parseBrief(input.text, input.language, input.mode, input.corrected));
  }

  revise(expectedRevision: number, artistText: string, reviewLanguage?: string) {
    const prior = this.#requireRevision(expectedRevision);
    // A replacement is an explicit artist revision. The prior voice transcript still has its own identity.
    return this.#draft(parseBrief(artistText, reviewLanguage ?? prior.source.language));
  }

  approve(expectedRevision: number) {
    const brief = this.#requireRevision(expectedRevision);
    this.#approval = approveBrief(brief, expectedRevision);
    this.#selection = null;
    return alternatives(this.#approval);
  }

  select(expectedRevision: number, id: DirectionId, donor?: DirectionId) {
    this.#requireRevision(expectedRevision);
    if (this.#approval === null) throw new Error("brief_needs_approval");
    this.#selection = selectDirection(this.#approval, id, donor);
    return selectionIntent(this.#selection);
  }

  approvedOutput(expectedRevision: number, selectionDigest: string) {
    this.#requireRevision(expectedRevision);
    if (this.#selection?.digest !== selectionDigest) throw new Error("stale_selection");
    return selectionIntent(this.#selection);
  }

  rejectDirections(expectedRevision: number): void {
    this.#requireRevision(expectedRevision);
    this.#selection = null;
    this.#approval = null;
  }

  discard(): void {
    this.#brief = null;
    this.#approval = null;
    this.#selection = null;
    this.#voice.discard();
  }

  #requireRevision(expected: number): CreativeBrief {
    if (this.#brief?.revision !== expected) throw new Error("stale_brief");
    return this.#brief;
  }
}
