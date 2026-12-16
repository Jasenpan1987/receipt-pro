// The trace of one processing run (T-023): everything needed to find out afterwards why a receipt
// came out wrong. Each run writes a JSON record and a copy of the photo under `traces/`, outside
// the session prefix, so a new session does not delete them. They are deleted after 7 days
// (builder, 2026-12-16). Nothing here may fail a receipt: callers catch and log.

import { createHash } from "node:crypto";

import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client
} from "@aws-sdk/client-s3";
import type { ReadTry } from "src/server/ai/read-receipt";
import type { Outcome } from "src/server/repo/receipts";
import type { Settings } from "src/server/repo/settings";

/** Builder, 2026-12-16: one week is enough to report a strange result. */
export const TRACE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export type Trace = {
  traceVersion: 1;
  receiptId: string;
  sessionId: string;
  userId: string;
  /** The receipt's processing run: 1 for the first read, 2 after one Regenerate, and so on. */
  attempt: number;
  receiptCreatedAt: string;
  startedAt: string;
  /** `startedAt` in the builder's own time, for reading by eye. */
  startedAtSydney: string;
  finishedAt: string;
  ms: number;
  photo: { key: string; traceKey?: string; bytes?: number; sha256?: string };
  /** The settings the prompt was built from. */
  settings?: Pick<Settings, "template" | "words" | "instructions">;
  /** The whole system prompt, exactly as sent: the fixed rules plus the user's settings. */
  systemPrompt?: string;
  model: string;
  /** Every call to DeepSeek, with its reply word for word. */
  tries: ReadTry[];
  /** What the reply parser kept. */
  reading?: { status: "ok" | "unreadable"; text: string };
  /** The text before and after code rewrote the leading date in the template's style. */
  dateStyle?: { before: string; after: string };
  outcome?: Outcome;
  /** False when a newer run or a new session made this run's outcome stale. */
  saved?: boolean;
  /** An unexpected error that stopped the run. */
  error?: string;
};

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function sydneyTime(date: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Australia/Sydney",
    dateStyle: "short",
    timeStyle: "medium"
  }).format(date);
}

/**
 * `traces/<userId>/<UTC day>/<UTC time>_<receiptId>_a<attempt>.json`, and the photo beside it as
 * `<receiptId>.jpg`. One folder per day, so a day's traces list together.
 */
export function traceKeys(
  userId: string,
  receiptId: string,
  attempt: number,
  startedAt: Date
): { json: string; photo: string } {
  const folder = `traces/${userId}/${utcDay(startedAt)}`;
  const time = startedAt.toISOString().slice(11, 19).replaceAll(":", "");
  return {
    json: `${folder}/${time}_${receiptId}_a${attempt}.json`,
    photo: `${folder}/${receiptId}.jpg`
  };
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Stores the trace and, when the run had it, the photo. Returns the trace's key. */
export async function writeTrace(
  s3: S3Client,
  bucket: string,
  trace: Trace,
  photo: Uint8Array | undefined
): Promise<string> {
  const keys = traceKeys(trace.userId, trace.receiptId, trace.attempt, new Date(trace.startedAt));
  const record: Trace = photo
    ? { ...trace, photo: { ...trace.photo, traceKey: keys.photo } }
    : trace;
  await Promise.all([
    s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: keys.json,
        Body: JSON.stringify(record, undefined, 2),
        ContentType: "application/json; charset=utf-8"
      })
    ),
    photo
      ? s3.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: keys.photo,
            Body: photo,
            ContentType: "image/jpeg"
          })
        )
      : undefined
  ]);
  return keys.json;
}

/** Deletes the user's trace objects older than TRACE_DAYS. Safe to repeat. Returns the count. */
export async function deleteOldTraces(
  s3: S3Client,
  bucket: string,
  userId: string,
  now = new Date()
): Promise<number> {
  const cutoff = now.getTime() - TRACE_DAYS * DAY_MS;
  let deleted = 0;
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: `traces/${userId}/`,
        ContinuationToken: token
      })
    );
    const old = (page.Contents ?? []).flatMap(object =>
      object.Key && object.LastModified && object.LastModified.getTime() < cutoff
        ? [object.Key]
        : []
    );
    for (let start = 0; start < old.length; start += 10) {
      await Promise.all(
        old
          .slice(start, start + 10)
          .map(key => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })))
      );
    }
    deleted += old.length;
    token = page.NextContinuationToken;
  } while (token);
  return deleted;
}
