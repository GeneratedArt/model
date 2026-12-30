# Offline speech fixture

Issue #260. The proposed `transcribe_local` operation validates purpose, opaque clip handle, language preference, duration and deadline. It obtains a temporary grant from a host and returns timed original-language segments, non-speech ranges and uncertainty alternatives. The included fixture decoder is injected. It does not access a physical device or load a speech model.

For example, the Spanish draft “treinta formas azules” can flag “trece formas azules” for review. Correcting it preserves a separate “use no red” segment. Silence, expired requests and denied or unresolved input cannot become an accepted transcript. Decoder scores are not calibrated confidence. The fixture scorer returns only word or character error counts, critical-phrase errors and false speech on silence by language.

```bash
python3 -B -m unittest discover -s native/python/art_speech
```

The broker and decoder ports are proposals until #175, #183, #185 and gateway ownership review the native speech operation. An eventual Whisper-compatible or whisper.cpp comparison needs a separately approved offline model, reviewed audio conversion and identical inputs. Correction time, real-time factor and peak memory remain unmeasured. Disable speech by withholding the local speech capability. Typed input is available separately.
