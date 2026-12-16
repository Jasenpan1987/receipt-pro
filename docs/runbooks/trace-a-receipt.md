# Runbook: Trace a Receipt

> **Purpose:** Find out why a receipt came out wrong, from the trace its read left behind (T-023).
> **Status:** Current
> **Verified against:** `scripts/replay-trace.ts` on a real trace in the real bucket, 2026-12-16

Every processing run leaves a trace for 7 days, even after a new session
(`docs/knowledge/architecture.md#tracing`). After 7 days it is gone, so trace a report soon.

1. Get the user ID. The one account keeps the ID the local data was written under:

   ```sh
   grep '^LOCAL_USER_ID=' .env.local
   ```

2. List the traces of the day. Folders are **UTC** days. Sydney is UTC+11 in summer and UTC+10
   in winter, so a receipt read before 11:00 (10:00 in winter) Sydney time sits in the previous
   UTC day's folder:

   ```sh
   env -u AWS_PROFILE aws s3 ls s3://receipt-pro-photos-jasen/traces/<userId>/<YYYY-MM-DD>/ --profile receipt-pro --region ap-southeast-2
   ```

   Each run has `<HHMMSS>_<receiptId>_a<run>.json` (UTC time; `a2` is the read after one
   Regenerate) and the photo `<receiptId>.jpg`.

3. To find a trace by what the receipt said, copy the day's records into the gitignored `.omt/`
   and search them:

   ```sh
   env -u AWS_PROFILE aws s3 sync s3://receipt-pro-photos-jasen/traces/<userId>/<YYYY-MM-DD>/ .omt/traces/<YYYY-MM-DD>/ --exclude '*.jpg' --profile receipt-pro --region ap-southeast-2
   grep -l '美心' .omt/traces/<YYYY-MM-DD>/*.json
   ```

4. Read the record. The fields in run order:

   | Field                                    | What it shows                                                           |
   | ---------------------------------------- | ----------------------------------------------------------------------- |
   | `settings`, `systemPrompt`               | The rules the model got, exactly as sent                                |
   | `tries[].reply`                          | Each DeepSeek reply, word for word                                      |
   | `tries[].modelId`, `tries[].fingerprint` | Which model answered; a new fingerprint means DeepSeek changed it       |
   | `tries[].accepted`, `tries[].error`      | Whether the parser took the reply; why a call failed                    |
   | `reading`                                | What the parser kept                                                    |
   | `dateStyle.before`, `dateStyle.after`    | The text before and after code rewrote the date in the template's style |
   | `outcome`, `saved`                       | What was written to the receipt, and whether it was still current       |

5. Replay it. This downloads the traced photo, reads it again with the traced prompt (3 times by
   default), and transcribes it word for word. It writes nothing; each run is a paid DeepSeek call:

   ```sh
   pnpm exec tsx --env-file=.env.local scripts/replay-trace.ts traces/<userId>/<YYYY-MM-DD>/<file>.json [runs]
   ```

6. Decide where it went wrong:

   | What the replay shows                                      | Where the problem is                                                         |
   | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
   | The transcription misreads the item or number              | Reading: the photo (blur, shadow, angle) or the model                        |
   | The transcription is right, the reply is wrong             | Conversion: the fixed rules, an example in them, or the user's settings      |
   | The reply is right, the saved text is wrong                | Code after the model: the parser or the date rewrite (`dateStyle`)           |
   | The replay differs from the trace, and the fingerprint too | DeepSeek changed the model behind `deepseek-flash`                           |
   | The replay differs from the trace, same fingerprint        | Run-to-run noise: the model is not fully deterministic even at temperature 0 |
