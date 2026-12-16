# Investigation: An Unrelated Item Read as 美心月饼

**Date:** 2026-12-16
**Type:** investigation
**Participants:** Builder; Claude
**Source:** The builder's report; DynamoDB and S3 read with profile `receipt-pro`; DeepSeek's update page (`https://api-docs.deepseek.com/updates`), read 2026-12-16; about 40 DeepSeek calls on the T-002 photos.

## Summary

The builder photographed a receipt, and one item, a drink or something else unrelated, came
out as 美心月饼, a product the builder had bought before. The builder then started a new
session, which deleted the receipt and its photo. Nothing else kept them: server logs record
only errors. The cause could not be confirmed. The only source of 美心月饼 is the example in
fixed rule 4, which the model sees on every read. The investigation led to T-023: every read now
keeps a trace for 7 days (`docs/runbooks/trace-a-receipt.md`).

## Findings

- **No other source.** The builder's settings held the template and three words (Nextra, Coles, Thai thae), no instructions. Each read carries no earlier receipt (ADR-006). 美心月饼 appears only in rule 4 of `src/server/ai/system-prompt.ts`: `小票印 MAXIMS MOONCAKE，写成 美心月饼`.
- **A precedent.** On 2026-11-16 a first draft of rule 4 listed bare brands, and a receipt printing 東鵬特飲 (a drink) came out as 维他奶, one of them (T-022). Examples were then tied to printed text. This report has the same shape.
- **The model changed two days earlier.** On 2026-12-14 DeepSeek moved `deepseek-flash` to "DeepSeek-V4.1-Flash-1214"; calling and pricing unchanged, nothing said about images. The app follows the alias. The fingerprint now answering is `73542ed2c8053d571c85d712aa4ac397`.
- **No regression on clear photos.** The seven T-002 photos, read twice each with the app's reader, gave the same results as on 2026-11-17, mistakes included (99.98 as 93.98; a Tongli receipt as five items).
- **Not reproduced.** Four photos with one item name blurred (or the whole photo blurred), the builder's real settings, three reads with the app's prompt and three with rule 4's example sentence removed: 美心月饼 0 of 24. Removing the example did not make the readings better, only different.
- **Unclear items go wrong in conversion more than in reading.** With a drink's name blurred, the model wrote the quantity line `3 @ $2.19` as an item, or dropped the drink and shifted every later name by one, or named it 豆腐. With the whole restaurant receipt blurred, it wrote the merchant as 新阿卡塔 and the year as 2025. A separate word-for-word transcription of the same photos read 牛車水 and the drink line's price correctly, so those were conversion errors; only the year was a reading error. Rule 11 (write `？？看不清`) was followed for two other blurred names.

## What This Means for receipt-pro

- The most likely cause is the conversion step taking a ready-made "brand + name" from the prompt for an item it could not name. A trace of the next case will confirm or refute it.
- Reading and conversion in one call hide which step failed. Splitting them (transcribe, then convert) would make every read traceable step by step, and gives the arithmetic check of `docs/records/investigations/2026-11-15_jev-as-receipt-checker.md` its input. That changes how a receipt is read and is the builder's call.
- The model behind `deepseek-flash` can change without notice. Traces record the fingerprint, so a change shows.
