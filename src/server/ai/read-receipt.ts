import { createDeepSeek } from "@ai-sdk/deepseek";
import {
  APICallError,
  generateText,
  jsonSchema,
  type LanguageModel,
  NoObjectGeneratedError,
  Output,
  RetryError
} from "ai";
import { parseReading, type Reading } from "src/server/ai/parse-reading";

export const MODEL_ID = "deepseek-flash";

/** Per try. Two tries stay under the 2-minute limit after which a receipt shows as failed. */
const CALL_TIMEOUT_MS = 45_000;

/** One retry on a blank or unusable reply (architecture.md#ai-call). */
const TRIES = 2;

/** `message` is plain Chinese, stored on the receipt and shown as is. */
export class ReadFailedError extends Error {
  override name = "ReadFailedError";
}

/**
 * One call to DeepSeek, as kept in the receipt's trace (T-023): what came back, word for word,
 * and which model version answered. `reply` is absent when the call itself failed.
 */
export type ReadTry = {
  try: number;
  startedAt: string;
  ms: number;
  /** The model that answered, as DeepSeek reports it. */
  modelId?: string;
  /** DeepSeek's `system_fingerprint`: changes when the model behind `deepseek-flash` changes. */
  fingerprint?: string;
  inputTokens?: number;
  outputTokens?: number;
  finishReason?: string;
  reply?: string;
  /** True when `parseReading` accepted the reply. */
  accepted: boolean;
  /** The call's error, for a call that failed. */
  error?: string;
};

function fingerprintOf(metadata: unknown): string | undefined {
  const value = (metadata as { deepseek?: { systemFingerprint?: unknown } } | undefined)?.deepseek
    ?.systemFingerprint;
  return typeof value === "string" ? value : undefined;
}

function describeError(error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause)) {
    return `${cause.name} ${cause.statusCode ?? ""}: ${cause.message}`.trim();
  }
  return cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
}

export function deepseekModel(apiKey: string): LanguageModel {
  return createDeepSeek({ apiKey })(MODEL_ID);
}

// Sets JSON mode (`response_format: json_object`); the SDK writes the schema into the system
// message. No `validate`, so the SDK does not judge the object: parseReading does.
const schema = jsonSchema<{ status: string; text: string }>({
  type: "object",
  properties: {
    status: { type: "string", enum: ["ok", "unreadable"] },
    text: { type: "string" }
  },
  required: ["status", "text"]
});

/** A plain Chinese message for a failed DeepSeek call. */
export function failureMessage(error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause)) {
    switch (cause.statusCode) {
      case 401:
        return "DeepSeek 密钥无效，请检查设置。";
      case 402:
        return "DeepSeek 余额不足，请充值后重新生成。";
      case 429:
        return "DeepSeek 太忙，请稍后重新生成。";
    }
  }
  if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
    return "AI 处理超时，请重新生成。";
  }
  return "AI 服务暂时不可用，请稍后重新生成。";
}

/**
 * Reads one receipt photo (upright JPEG). Each receipt is its own request with no history
 * (ADR-006). Throws ReadFailedError with a message for the user. `onTry` hears about every
 * call to DeepSeek, failed ones included, before this function returns or throws.
 */
export async function readReceipt(input: {
  model: LanguageModel;
  system: string;
  photo: Uint8Array;
  onTry?: (record: ReadTry) => void;
}): Promise<Reading> {
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const started = new Date();
    const record = (fields: Omit<ReadTry, "try" | "startedAt" | "ms">) =>
      input.onTry?.({
        try: attempt,
        startedAt: started.toISOString(),
        ms: Date.now() - started.getTime(),
        ...fields
      });
    let reply: string;
    let meta: Omit<ReadTry, "try" | "startedAt" | "ms" | "accepted" | "reply">;
    try {
      const result = await generateText({
        model: input.model,
        system: input.system,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "读这张小票。" },
              { type: "file", data: input.photo, mediaType: "image/jpeg" }
            ]
          }
        ],
        output: Output.object({ schema }),
        // T-002: thinking off is about 2 s instead of 3–38 s, and no less accurate (G-007).
        // Reading a receipt has one right answer: no sampling randomness, so the same photo gives
        // the same text (DeepSeek defaults to 1.0).
        temperature: 0,
        providerOptions: { deepseek: { thinking: { type: "disabled" } } },
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS)
      });
      reply = result.text;
      meta = {
        modelId: result.response.modelId,
        fingerprint: fingerprintOf(result.providerMetadata),
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        finishReason: result.finishReason
      };
    } catch (error) {
      if (!NoObjectGeneratedError.isInstance(error)) {
        record({ accepted: false, error: describeError(error) });
        throw new ReadFailedError(failureMessage(error), { cause: error });
      }
      // The reply was not one clean JSON object; parseReading decides whether it is usable.
      reply = error.text ?? "";
      meta = {
        modelId: error.response?.modelId,
        inputTokens: error.usage?.inputTokens,
        outputTokens: error.usage?.outputTokens,
        finishReason: error.finishReason
      };
    }
    const reading = parseReading(reply);
    record({ ...meta, reply, accepted: reading !== undefined });
    if (reading) {
      return reading;
    }
  }
  throw new ReadFailedError("AI 返回的内容无法使用，请重新生成。");
}
