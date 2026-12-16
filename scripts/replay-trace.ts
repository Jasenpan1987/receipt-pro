// T-023: replays one trace. Downloads the traced photo, reads it again with the traced system
// prompt, and transcribes it word for word, so a wrong result can be pinned on the reading or on
// the conversion. Writes nothing. Each run is a paid DeepSeek call.
//
//   pnpm exec tsx --env-file=.env.local scripts/replay-trace.ts <trace key> [runs, default 3]
//
// The trace key comes from `docs/runbooks/trace-a-receipt.md`, e.g.
// traces/<userId>/2026-12-16/103702_<receiptId>_a1.json

import { GetObjectCommand } from "@aws-sdk/client-s3";
import { generateText } from "ai";
import { getModel } from "src/server/ai/model";
import { readReceipt, type ReadTry } from "src/server/ai/read-receipt";
import { getAws } from "src/server/aws";
import { getAwsConfig } from "src/server/config";
import type { Trace } from "src/server/trace";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

const TRANSCRIBE = `逐行抄写这张小票上印的所有文字。原样照抄：不翻译、不改写、不省略、不合并行，繁体就写繁体。看不清的字写成 ?。
只返回 JSON：{"lines": ["第一行", "第二行", ...]}`;

const [key, runsArgument] = process.argv.slice(2);
if (!key?.startsWith("traces/") || !key.endsWith(".json")) {
  console.error("Usage: scripts/replay-trace.ts traces/<userId>/<day>/<file>.json [runs]");
  process.exit(1);
}
const runs = Number(runsArgument ?? 3);

const { s3 } = getAws();
const bucket = getAwsConfig().bucketName;

async function download(objectKey: string): Promise<Uint8Array> {
  const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }));
  if (!Body) {
    throw new Error(`${objectKey} has no body.`);
  }
  return Body.transformToByteArray();
}

const trace = JSON.parse(new TextDecoder().decode(await download(key))) as Trace;
console.log(`Trace of receipt ${trace.receiptId}, run ${trace.attempt}, ${trace.startedAtSydney}`);
for (const tried of trace.tries) {
  console.log(
    `  then, call ${tried.try}: ${tried.modelId ?? "-"} ${tried.fingerprint ?? "-"}, ` +
      `${tried.ms} ms, accepted ${tried.accepted}${tried.error ? `, error ${tried.error}` : ""}`
  );
  console.log(`    reply: ${tried.reply ?? "(none)"}`);
}
console.log(`  then, saved: ${JSON.stringify(trace.outcome)}`);
if (!trace.photo.traceKey || !trace.systemPrompt) {
  console.error("This trace has no photo copy or no prompt, so it cannot be replayed.");
  process.exit(1);
}
const photo = await download(trace.photo.traceKey);

console.log(`\nNow, ${runs} read(s) with the traced prompt:`);
for (let run = 1; run <= runs; run++) {
  const tries: ReadTry[] = [];
  const reading = await readReceipt({
    model: getModel(),
    system: trace.systemPrompt,
    photo,
    onTry: record => tries.push(record)
  }).catch((error: Error) => ({ status: "failed", text: error.message }));
  const last = tries.at(-1);
  console.log(`  ${run}. [${last?.fingerprint ?? "-"}] ${reading.text}`);
}

console.log("\nNow, word-for-word transcription (what the model reads, before any conversion):");
const transcription = await generateText({
  model: getModel(),
  system: TRANSCRIBE,
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "抄写这张小票。" },
        { type: "file", data: photo, mediaType: "image/jpeg" }
      ]
    }
  ],
  temperature: 0,
  providerOptions: { deepseek: { thinking: { type: "disabled" } } },
  maxRetries: 1
});
const text = transcription.text;
try {
  const { lines } = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as {
    lines: string[];
  };
  for (const line of lines) {
    console.log(`  ${line}`);
  }
} catch {
  console.log(text);
}
