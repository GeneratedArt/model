# Local voice to artistic intent

Baseline main is `d1752f4124abb2bc5ff45c8caf8b64e5a03d3f2a`. The pull request records the tested feature commit, exact test totals, and fixture evidence. The feature extends the merged #282 workflow and coordinates with the previously documented #2 ownership proposal.

| Issue | Reproducible result                                                                                                                                                                                                                 | Remaining dependency                                                                                                                                                                                  |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #260  | Prepared Python Whisper and whisper.cpp adapters check native host admission, PCM, model identity, duration and memory. Synthetic decoder tests cover silence, uncertain quantities, negation, code switching, expiry and deletion. | Approved local runtime, permitted model files and a separately approved offline corpus with independent transcripts. WER, correction time and ASR real-time factor remain unmeasured on a real model. |
| #278  | Mock capture, push-to-talk, keyboard-equivalent controls, local WAV import and one-use in-memory PCM. The TS/Python fixture zeros PCM and refuses stale or unauthorized writes before intent approval.                              | Separately authorized physical device validation and host UI wiring, including actual assistive technology.                                                                                           |
| #261  | EN, ES and FR grammar plus mixed-language fixtures; subject, atmosphere, emotion, dimensions and intent projection carry field provenance. Contradictions block approval.                                                           | General natural-language extraction outside the documented grammar and authorized model-based evaluation.                                                                                             |
| #262  | Distinct finite structural options with metaphor-specific rationales, palette held constant, explicit constraints and session revision controls.                                                                                    | Independent aesthetic review of the proposed directions and rendering by the downstream owners.                                                                                                       |

```bash
python3 -B -m unittest discover -s native/python/art_speech
python3 -B native/python/art_speech/benchmark.py
node scripts/test.mjs native/contracts apps/voice-input research/art-direction apps/art-dialogue packages/art-output-plans apps/concept-studio
pnpm check
```

With the privacy fixture, the Spanish spoken quantity and French exclusion are preserved. The reviewer confirms thirteen birds, retains the exclusion of red, and chooses among different structures for a quiet storm. Both transcript acceptance and brief approval are explicit. Unsupported or contradictory clauses remain drafts until revised. The prepared decoder fixtures exercise host contracts with original synthetic PCM. The benchmark repeats each adapter fixture 20 times on a 300 ms clip and reports local orchestration time and Python allocations. No physical device or actual ASR model was exercised. The authorized Drive folder had no files attached to the workspace.

Disable voice by withholding the host capture or speech capability and use the typed path. Declining a direction leaves the session at review. Shared gateway and runtime registration remain coordinated with the existing #11, #175, #183, #185 and #190 work.
