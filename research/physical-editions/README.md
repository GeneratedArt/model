# Physical editions and provenance

Owned by [#36](https://github.com/GeneratedArt/model/issues/36). Conditional research on whether a print or installation pilot would be justified. Everything here is synthetic: no order, supplier contact, certificate, mint or physical sample exists.

**Recommendation today: defer both print and exhibition.** There is no permission, artist approval, demand evidence, cost data, sample or privacy review for either.

```bash
node research/physical-editions/src/example.ts
```

## Three separate questions

| Question                     | Evidence that could answer it                                       | Not evidence                      |
| ---------------------------- | ------------------------------------------------------------------- | --------------------------------- |
| Who owns the digital token?  | The chain                                                           | A certificate or a print          |
| Who holds the object?        | A private custody record                                            | Token ownership, a shipping label |
| Is this object the real one? | An independent examination of the object against its current record | A QR code, NFC tag or serial      |

A locator is random text that says where to look. Anyone can copy it, so a scan alone always answers `not_established`. This model does not cover NFC chips that sign a challenge, which would need their own security study.

## Model

- **Master:** image digest, pixel size, ICC profile and crop. Changing any of them needs a new approval.
- **Print check:** 3000 pixels over 10 inches is 300 DPI. It covers the file and never a printed result.
- **Permission:** one route, one master, one period, and revocable. Print permission does not include exhibition.
- **Certificate:** linked versions with reissue, revocation and replacement. A replacement keeps the edition number and raises the copy count, so the edition never grows.
- **Private fulfilment:** delivery address and claimed serial, in a separate record that the public view cannot read.
- **Installation:** works offline for a limited time, says when it last checked, and then shows a notice.

## Go, defer or reject

- **Go** needs all of: permission for the route, the artist's approval of the exact master, enough outside commitments, income above full cost per unit, a real sample accepted by a person, and a passed privacy review. It then goes to the owner.
- **Defer** if any of these is unknown.
- **Reject** if the artist declines, permission is revoked, a sample or the privacy review fails, or each unit loses money.

## What the product stores now

Read at `GeneratedArt/website@363e142`, in `workers/api/src/routes/editions.ts` and `workers/api/migrations/0001_init.sql`:

- `physical_editions` has one row per edition, so it cannot record a replacement or an earlier certificate.
- The shipping address is in the same row as the print specification and status. The public edition route does not read that table today.
- The person making the request supplies the serial (`dongle`), so it proves nothing about an object.
- The row has no master, colour profile, crop, permission or certificate version.

These are observations for the product owner. This repository changes nothing there.

## Not done

No physical sample, colour measurement, printer, paper, tag or venue was tested. Demand and costs were not researched. The related Drive documents could not be opened from this environment, so nothing here relies on them. Legal questions about resale, moral rights and privacy law need a qualified person.
