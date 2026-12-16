import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client
} from "@aws-sdk/client-s3";
import {
  deleteOldTraces,
  sha256,
  sydneyTime,
  type Trace,
  traceKeys,
  writeTrace
} from "src/server/trace";

// Records every command; answers ListObjectsV2 with the given pages.
function stubS3(pages: { Contents?: { Key: string; LastModified: Date }[] }[] = []) {
  const sent: unknown[] = [];
  let page = 0;
  const s3 = {
    send: vi.fn(async (command: unknown) => {
      sent.push(command);
      if (command instanceof ListObjectsV2Command) {
        const next = pages[page++] ?? {};
        return { ...next, NextContinuationToken: page < pages.length ? `t${page}` : undefined };
      }
      return {};
    })
  } as unknown as S3Client;
  return { s3, sent };
}

const trace: Trace = {
  traceVersion: 1,
  receiptId: "r-1",
  sessionId: "s-1",
  userId: "u-1",
  attempt: 2,
  receiptCreatedAt: "2026-12-16T10:00:00.000Z",
  startedAt: "2026-12-16T10:05:09.123Z",
  startedAtSydney: "2026-12-16 21:05:09",
  finishedAt: "2026-12-16T10:05:11.000Z",
  ms: 1877,
  photo: { key: "photos/u-1/s-1/r-1.jpg", bytes: 3 },
  systemPrompt: "RULES 美心月饼",
  model: "deepseek-flash",
  tries: [{ try: 1, startedAt: "2026-12-16T10:05:09.200Z", ms: 1700, accepted: true, reply: "{}" }],
  outcome: { status: "done", text: "2026 年 12 月 16 日 通利 东鹏特饮 6.57 共6.57，现金" },
  saved: true
};

describe("traceKeys", () => {
  // A new session deletes `photos/<user>/<session>/`; traces must live outside it.
  it("puts traces outside the session's photo prefix, one folder per UTC day", () => {
    expect(traceKeys("u-1", "r-1", 2, new Date("2026-12-16T10:05:09.123Z"))).toEqual({
      json: "traces/u-1/2026-12-16/100509_r-1_a2.json",
      photo: "traces/u-1/2026-12-16/r-1.jpg"
    });
  });
});

describe("sydneyTime", () => {
  it("shows the builder's own clock, daylight saving included", () => {
    expect(sydneyTime(new Date("2026-12-16T10:37:36Z"))).toBe("2026-12-16 21:37:36");
    expect(sydneyTime(new Date("2026-07-01T00:00:00Z"))).toBe("2026-07-01 10:00:00");
  });
});

describe("writeTrace", () => {
  it("stores the record as UTF-8 JSON and the photo beside it", async () => {
    const { s3, sent } = stubS3();
    const photo = new Uint8Array([0xff, 0xd8, 0xff]);
    const key = await writeTrace(s3, "bucket", trace, photo);

    expect(key).toBe("traces/u-1/2026-12-16/100509_r-1_a2.json");
    const puts = sent.filter(c => c instanceof PutObjectCommand).map(c => c.input);
    expect(puts.map(p => p.Key).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "traces/u-1/2026-12-16/100509_r-1_a2.json",
      "traces/u-1/2026-12-16/r-1.jpg"
    ]);
    const json = puts.find(p => p.ContentType === "application/json; charset=utf-8");
    const stored = JSON.parse(String(json?.Body));
    expect(stored.systemPrompt).toBe("RULES 美心月饼");
    expect(stored.photo.traceKey).toBe("traces/u-1/2026-12-16/r-1.jpg");
    expect(stored.tries[0].reply).toBe("{}");
    expect(puts.find(p => p.ContentType === "image/jpeg")?.Body).toBe(photo);
  });

  it("stores the record alone when the run never got the photo", async () => {
    const { s3, sent } = stubS3();
    await writeTrace(s3, "bucket", trace, undefined);
    const puts = sent.filter(c => c instanceof PutObjectCommand);
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0].input.Body)).photo.traceKey).toBeUndefined();
  });
});

describe("deleteOldTraces", () => {
  const now = new Date("2026-12-16T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * day);

  it("deletes only the user's objects older than 7 days, across pages", async () => {
    const { s3, sent } = stubS3([
      {
        Contents: [
          { Key: "traces/u-1/2026-12-08/a.json", LastModified: at(8) },
          { Key: "traces/u-1/2026-12-09/b.json", LastModified: at(7.01) }
        ]
      },
      {
        Contents: [
          { Key: "traces/u-1/2026-12-09/c.json", LastModified: at(6.99) },
          { Key: "traces/u-1/2026-12-16/d.jpg", LastModified: at(0) }
        ]
      }
    ]);
    await expect(deleteOldTraces(s3, "bucket", "u-1", now)).resolves.toBe(2);

    const lists = sent.filter(c => c instanceof ListObjectsV2Command).map(c => c.input);
    expect(lists.map(l => l.Prefix)).toEqual(["traces/u-1/", "traces/u-1/"]);
    expect(lists[1].ContinuationToken).toBe("t1");
    const deleted = sent.filter(c => c instanceof DeleteObjectCommand).map(c => c.input.Key);
    expect(deleted.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "traces/u-1/2026-12-08/a.json",
      "traces/u-1/2026-12-09/b.json"
    ]);
  });

  it("does nothing when there are no traces", async () => {
    const { s3, sent } = stubS3([{}]);
    await expect(deleteOldTraces(s3, "bucket", "u-1", now)).resolves.toBe(0);
    expect(sent.filter(c => c instanceof DeleteObjectCommand)).toHaveLength(0);
  });
});

describe("sha256", () => {
  it("identifies the exact bytes that were read", () => {
    expect(sha256(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });
});
