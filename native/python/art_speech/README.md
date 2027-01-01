# Offline speech fixture

Issue #260. The proposed `transcribe_local` operation validates purpose, opaque clip handle, language preference, duration and deadline. It obtains a temporary grant from a host and returns timed original-language segments, non-speech ranges and uncertainty alternatives. The included fixture decoder is injected. It does not access a physical device or load a speech model.

For example, the Spanish draft “treinta formas azules” can flag “trece formas azules” for review. Correcting it preserves a separate “use no red” segment. Silence, expired requests and denied or unresolved input cannot become an accepted transcript. Decoder scores are not calibrated confidence. The fixture scorer returns only word or character error counts, critical-phrase errors and false speech on silence by language.

```bash
python3 -B -m unittest discover -s native/python/art_speech
```

The broker and decoder ports are proposals until #175, #183, #185 and gateway ownership review the native speech operation. An eventual Whisper-compatible or whisper.cpp comparison needs a separately approved offline model, reviewed audio conversion and identical inputs. Correction time, real-time factor and peak memory remain unmeasured. Disable speech by withholding the local speech capability. Typed input is available separately.

## Prepared local decoders

`transcribe_verified` is the opt-in port for an already prepared Python Whisper model or an injected whisper.cpp worker. The approved host binds the request to model and decoder digests, the isolated runtime, a resource budget and an ephemeral PCM handle. Both backends receive processor-ready mono PCM16 at 16 kHz. Python Whisper converts that PCM to float32, explicitly selects original-language transcription and disables conditioning on preceding text. The whisper.cpp binding supplies the same timed result shape without invoking a shell or downloading anything.

The adapter requires the independent host grant before opening the clip, before decoding and before returning non-silent results. It bounds accepted transcript size, refuses missing or excessive memory observations, and releases the clip on denial or failure after opening. The supervisor must enforce actual memory and deadlines if a decoder is stalled. Entirely zero PCM is treated as silence without starting a decoder. This gate does not classify natural ambience. Negations, numerical quantities, technical terms and low decoder scores can require human review. The versioned private payload identifies a score as decoder log probability or unavailable. It never presents those scores as calibrated confidence.

The Python and whisper.cpp tests execute scripted prepared adapters. Local model files, a qualified runtime and approved audio are needed to measure actual decoding quality or compare backends. The existing scorer also reports correction time, real-time factor and peak memory when the measurements were supplied. Missing measurements stay unknown.
