/** Bind labelled native controls to VoiceInput and VoiceConcept. The host owns consent grants. */
export function mountVoiceReview(container, { voice, concept, consent, onIntent }) {
  const element = (tag, text) => {
    const node = container.ownerDocument.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  const button = (label, action) => {
    const node = element("button", label);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  };
  const status = element("p");
  status.setAttribute("role", "status");
  const controls = element("div");
  const review = element("div");
  const typed = element("textarea");
  const typedLabel = element("label", "Type your artistic idea");
  typedLabel.append(typed);
  const language = element("input");
  language.value = "en";
  const languageLabel = element("label", "Language tag");
  languageLabel.append(language);
  const browser = container.ownerDocument.defaultView;
  const discard = () => {
    concept.discard();
    typed.value = "";
    render();
  };
  let key;
  let disposed = false;

  async function act(action, focusSegment) {
    try {
      const pending = action();
      render();
      await pending;
      render();
      if (focusSegment) {
        for (const entry of review.querySelectorAll("textarea")) {
          if (entry.dataset.segment === focusSegment) entry.focus();
        }
      }
    } catch {
      render();
      status.textContent = "The change could not be applied. Review the current transcript.";
    }
  }

  function render() {
    if (disposed) return;
    const draft = voice.draft();
    const { state, label } = voice.status();
    const next = `${state}:${draft?.revision ?? ""}`;
    if (next === key) return;
    key = next;
    status.textContent = label;
    const wasInControls = controls.contains(container.ownerDocument.activeElement);
    const record = button("Start recording", () => void act(() => voice.begin(consent())));
    const stop = button("Stop and transcribe", () => void act(() => voice.stop()));
    const pause = button(
      state === "paused" ? "Resume" : "Pause",
      () => void act(() => voice.togglePause()),
    );
    const cancel = button("Discard voice input", discard);
    record.disabled = !["idle", "denied", "discarded", "accepted"].includes(state);
    stop.disabled = pause.disabled = !["recording", "paused"].includes(state);
    controls.replaceChildren(record, stop, pause, cancel);
    if (wasInControls) (record.disabled ? (stop.disabled ? cancel : stop) : record).focus();
    review.replaceChildren();
    if (!draft) return;
    review.append(
      element(
        "p",
        draft.evidenceClass === "synthetic" ? "Scripted transcript fixture" : "Local transcript",
      ),
    );
    const pending = new Set();
    for (const [index, segment] of draft.segments.entries()) {
      const form = element("div");
      const label = element(
        "label",
        `Segment ${index + 1}, ${segment.language}, ${segment.startMs}–${segment.endMs} ms`,
      );
      const edit = element("textarea");
      edit.lang = segment.language;
      edit.value = segment.text;
      edit.maxLength = 2048;
      edit.dataset.segment = segment.id;
      edit.addEventListener("input", () => {
        if (edit.value === segment.text) pending.delete(segment.id);
        else pending.add(segment.id);
        accept.disabled = reviewNeeded || pending.size > 0;
      });
      label.append(edit);
      form.append(
        label,
        button(
          "Save correction",
          () => void act(() => voice.correct(draft.revision, segment.id, edit.value), segment.id),
        ),
      );
      if (segment.ambiguity !== null) {
        form.append(element("p", `Review needed (${segment.ambiguity.replaceAll("_", " ")}).`));
        for (const text of segment.alternatives) {
          form.append(
            button(
              `Use “${text}”`,
              () => void act(() => voice.correct(draft.revision, segment.id, text), segment.id),
            ),
          );
        }
        form.append(
          button(
            "Confirm wording",
            () => void act(() => voice.acknowledge(draft.revision, segment.id), segment.id),
          ),
        );
      }
      review.append(form);
    }
    review.append(
      button("Undo correction", () => void act(() => voice.undoCorrection(draft.revision))),
    );
    const accept = button(
      "Use transcript for artistic intent",
      () => void act(() => onIntent(concept.acceptTranscript(draft.revision))),
    );
    const reviewNeeded = draft.segments.some(({ ambiguity }) => ambiguity !== null);
    accept.disabled = reviewNeeded;
    review.append(accept);
  }
  container.append(
    status,
    controls,
    review,
    typedLabel,
    languageLabel,
    button(
      "Use typed idea",
      () => void act(() => onIntent(concept.typed(typed.value, language.value))),
    ),
  );
  browser?.addEventListener("pagehide", discard);
  const timer = browser?.setInterval(render, 250);
  render();
  return () => {
    disposed = true;
    concept.discard();
    typed.value = "";
    browser?.removeEventListener("pagehide", discard);
    browser?.clearInterval(timer);
    container.replaceChildren();
  };
}
