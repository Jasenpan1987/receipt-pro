import { applyTemplateDateStyle } from "src/server/ai/date-style";
import { getModel } from "src/server/ai/model";
import { MODEL_ID, ReadFailedError, readReceipt } from "src/server/ai/read-receipt";
import { buildSystemPrompt, DEFAULT_TEMPLATE } from "src/server/ai/system-prompt";
import { getAws } from "src/server/aws";
import { getAwsConfig } from "src/server/config";
import { errorResponse } from "src/server/http";
import { requireUser } from "src/server/identity";
import { getPhoto } from "src/server/photos";
import {
  findReceipt,
  finishAttempt,
  type Outcome,
  type Receipt,
  startAttempt
} from "src/server/repo/receipts";
import { getCurrentSession } from "src/server/repo/sessions";
import { getSettings, saveTemplateIfMissing } from "src/server/repo/settings";
import { getStore, type Store } from "src/server/repo/store";
import { deleteOldTraces, sha256, sydneyTime, type Trace, writeTrace } from "src/server/trace";
import type { ProcessReceiptResponse } from "src/shared/api-types";

/**
 * Reads the photo with the user's current settings. Never throws: a failure is an outcome.
 * Fills `trace` with each step on the way (T-023), and returns the photo for the trace's copy.
 */
async function run(
  store: Store,
  receipt: Receipt,
  trace: Trace
): Promise<{ outcome: Outcome; hadTemplate: boolean; photo?: Uint8Array }> {
  let hadTemplate = true;
  let photo: Uint8Array | undefined;
  try {
    const { s3 } = getAws();
    const [settings, stored] = await Promise.all([
      getSettings(store, receipt.userId),
      getPhoto(s3, getAwsConfig().bucketName, receipt.photoKey)
    ]);
    photo = stored;
    trace.photo = { key: receipt.photoKey, bytes: photo.byteLength, sha256: sha256(photo) };
    trace.settings = {
      template: settings.template,
      words: settings.words,
      instructions: settings.instructions
    };
    hadTemplate = settings.template !== undefined;
    const system = buildSystemPrompt(settings);
    trace.systemPrompt = system;
    const reading = await readReceipt({
      model: getModel(),
      system,
      photo,
      onTry: record => trace.tries.push(record)
    });
    trace.reading = reading;
    const template = settings.template?.text ?? DEFAULT_TEMPLATE;
    let outcome: Outcome = { status: "unreadable" };
    if (reading.status === "ok") {
      const text = applyTemplateDateStyle(reading.text, template);
      trace.dateStyle = { before: reading.text, after: text };
      outcome = { status: "done", text };
    }
    return { outcome, hadTemplate, photo };
  } catch (error) {
    trace.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (error instanceof ReadFailedError) {
      console.error(
        `[receipt-pro] Reading receipt ${receipt.receiptId} failed:`,
        error.cause ?? error.message
      );
      return { outcome: { status: "failed", error: error.message }, hadTemplate, photo };
    }
    console.error(`[receipt-pro] Processing receipt ${receipt.receiptId} failed:`, error);
    return { outcome: { status: "failed", error: "处理出错，请重新生成。" }, hadTemplate, photo };
  }
}

/**
 * Stores the trace and prunes the user's old ones. A trace never fails the receipt: errors are
 * logged. The log line names the trace and carries no receipt content, because CloudWatch keeps
 * logs 14 days and receipt content is kept 7 (builder, 2026-12-16).
 */
async function keepTrace(trace: Trace, photo: Uint8Array | undefined): Promise<void> {
  const last = trace.tries.at(-1);
  try {
    const key = await writeTrace(getAws().s3, getAwsConfig().bucketName, trace, photo);
    console.info(
      `[receipt-pro] Receipt ${trace.receiptId} run ${trace.attempt}: ` +
        `${trace.outcome?.status ?? "unknown"} in ${trace.ms} ms, ${trace.tries.length} DeepSeek ` +
        `call(s), model ${last?.modelId ?? "-"} ${last?.fingerprint ?? "-"}, trace ${key}`
    );
  } catch (error) {
    console.error(`[receipt-pro] Writing the trace of receipt ${trace.receiptId} failed:`, error);
  }
  try {
    await deleteOldTraces(getAws().s3, getAwsConfig().bucketName, trace.userId);
  } catch (error) {
    console.error("[receipt-pro] Deleting old traces failed:", error);
  }
}

/**
 * Runs one receipt through DeepSeek and stores the result. The phone calls this after the
 * upload returns; every device learns the result from the session, not from this response.
 */
export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> }
): Promise<Response> {
  const auth = await requireUser();
  if ("response" in auth) {
    return auth.response;
  }
  const { userId } = auth;
  const { id } = await context.params;
  try {
    const store = getStore();
    const session = await getCurrentSession(store, userId);
    const receipt = session ? await findReceipt(store, session.sessionId, id) : undefined;
    if (!receipt) {
      return errorResponse(404, "找不到这张小票。");
    }

    const attempt = await startAttempt(store, receipt);
    if (attempt === undefined) {
      return errorResponse(409, "这张小票已经在处理了。");
    }

    const started = new Date();
    const trace: Trace = {
      traceVersion: 1,
      receiptId: receipt.receiptId,
      sessionId: receipt.sessionId,
      userId,
      attempt,
      receiptCreatedAt: receipt.createdAt,
      startedAt: started.toISOString(),
      startedAtSydney: sydneyTime(started),
      finishedAt: started.toISOString(),
      ms: 0,
      photo: { key: receipt.photoKey },
      model: MODEL_ID,
      tries: []
    };
    const { outcome, hadTemplate, photo } = await run(store, receipt, trace);
    trace.outcome = outcome;
    try {
      trace.saved = await finishAttempt(store, { ...receipt, attempts: attempt }, attempt, outcome);
    } catch (error) {
      trace.error = `Saving the outcome failed: ${error instanceof Error ? error.message : error}`;
      throw error;
    } finally {
      const finished = new Date();
      trace.finishedAt = finished.toISOString();
      trace.ms = finished.getTime() - started.getTime();
      // Before the response: Lambda may freeze the function once the response is sent.
      await keepTrace(trace, photo);
    }
    // S-03 criterion 7 (builder, 2026-11-15): with no template yet, the builder's usual template is
    // saved, not the first output, which would carry that receipt's items and slips into every
    // later one.
    if (!hadTemplate) {
      await saveTemplateIfMissing(store, userId, DEFAULT_TEMPLATE);
    }
    return Response.json({ status: outcome.status } satisfies ProcessReceiptResponse);
  } catch (error) {
    console.error(`[receipt-pro] POST /api/receipts/${id}/process failed:`, error);
    return errorResponse(500, "处理出错，请重新生成。");
  }
}
