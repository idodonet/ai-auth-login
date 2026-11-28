import { setTimeout } from "node:timers/promises";
import { APIError, RateLimitError } from "openai";
import { discardResponse, hasBackpressure } from "./http.js";
import { parseSSE, encodeSSE, streamSSE } from "./protocols/sse.js";
import type { JSONBody } from "./protocols/openai.js";
import { ResponsesRecovery } from "./protocols/responses-recovery.js";

const recoveryStates = new WeakMap<Response, { retried: boolean }>();
/** Read at terminal capture, since a response can start retrying after its headers arrive. */
export function wasStreamRecovered(response: Response): boolean {
  return recoveryStates.get(response)?.retried ?? false;
}

function interrupted(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  const cause = error.cause;
  const causeCode = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  return (
    /^(?:Gemini|Upstream (?:Anthropic|Responses|Chat)|Interactions|Provider) stream ended before completion$/.test(
      error.message,
    ) ||
    error.message === "Truncated Devin stream" ||
    (error instanceof TypeError && /^(?:fetch failed|terminated)$/.test(error.message)) ||
    [code, causeCode].some((value) =>
      [
        "ECONNRESET",
        "ETIMEDOUT",
        "EPIPE",
        "UND_ERR_SOCKET",
        "UND_ERR_BODY_TIMEOUT",
        "ERR_STREAM_PREMATURE_CLOSE",
      ].includes(String(value)),
    )
  );
}

/** Recover SDK text output with a new generation; never claim transport resumption. */
export async function recoverStream(
  request: Request,
  send: (request: Request) => Promise<Response>,
  retries: number,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const responses = path === "/v1/responses";
  if (
    !retries ||
    request.method !== "POST" ||
    !["/v1/chat/completions", "/v1/responses"].includes(path)
  )
    return send(request);
  let input: JSONBody;
  try {
    input = (await request.clone().json()) as JSONBody;
  } catch {
    return send(request);
  }
  if (
    !input?.stream ||
    (!responses && !Array.isArray(input.messages)) ||
    (responses && typeof input.input !== "string" && !Array.isArray(input.input)) ||
    (input.n && input.n !== 1) ||
    input.tools?.length ||
    input.functions?.length ||
    (input.response_format && input.response_format.type !== "text") ||
    (input.text?.format && input.text.format.type !== "text") ||
    input.modalities?.some((value: unknown) => value !== "text") ||
    input.audio ||
    input.background ||
    input.conversation ||
    (input.messages ?? []).some(
      (message: JSONBody) =>
        message?.tool_calls ||
        message?.function_call ||
        ["tool", "function"].includes(message?.role),
    ) ||
    (responses &&
      Array.isArray(input.input) &&
      input.input.some(
        (item: JSONBody) => item?.type && !["message", "reasoning"].includes(item.type),
      ))
  )
    return send(request);
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const makeRequest = (body: JSONBody) =>
    new Request(request.url, { method: "POST", headers, signal, body: JSON.stringify(body) });
  const initial = await send(makeRequest(input));
  if (!initial.ok || !initial.body) return initial;
  const recoveryState = { retried: false };

  async function* events(): AsyncGenerator<Uint8Array> {
    let response = initial,
      answer = "",
      id: string | undefined,
      created: number | undefined;
    let unsafe = false;
    const timeline = responses ? new ResponsesRecovery() : undefined;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let terminal = false;
      try {
        if (attempt) {
          recoveryState.retried = true;
          // Continuations are new generations, not idempotent replays of the first request.
          headers.delete("idempotency-key");
          const messages =
            !responses && answer
              ? [
                  ...input.messages,
                  { role: "assistant", content: answer },
                  {
                    role: "user",
                    content:
                      "Continue the previous assistant answer from its final character. Output only the continuation, without repeating prior text or adding a preamble.",
                  },
                ]
              : input.messages;
          const history =
            typeof input.input === "string"
              ? [{ role: "user", content: input.input }]
              : input.input;
          const continuation =
            responses && answer
              ? [
                  ...history,
                  { role: "assistant", content: [{ type: "output_text", text: answer }] },
                  {
                    role: "user",
                    content: [
                      {
                        type: "input_text",
                        text: "Continue the previous assistant answer from its final character. Output only the continuation, without repeating prior text or adding a preamble.",
                      },
                    ],
                  },
                ]
              : input.input;
          response = await send(
            makeRequest(responses ? { ...input, input: continuation } : { ...input, messages }),
          );
          if (!response.ok) {
            if (hasBackpressure(response) || response.headers.get("x-should-retry") === "false") {
              void discardResponse(response);
              if (response.status === 429)
                throw new RateLimitError(
                  429,
                  undefined,
                  "Stream continuation was rate limited.",
                  response.headers,
                );
              throw new APIError(
                response.status,
                undefined,
                "Stream continuation was rejected.",
                response.headers,
              );
            }
            let error: object | undefined;
            try {
              const value: unknown = ((await response.json()) as JSONBody).error;
              if (value && typeof value === "object") error = value;
            } catch {
              error = undefined;
            }
            if ([408, 409].includes(response.status) || response.status >= 500) {
              throw new Error("Provider stream ended before completion");
            }
            yield encodeSSE(undefined, {
              error:
                error && typeof error === "object"
                  ? error
                  : {
                      message: `Stream continuation failed (${response.status})`,
                      code: "stream_recovery_failed",
                    },
            });
            return;
          }
        }
        if (!response.body) throw new Error("Provider stream ended before completion");
        for await (const event of parseSSE(response.body, signal)) {
          signal.throwIfAborted();
          if (event.data === "[DONE]") {
            if (!responses) terminal = true;
            break;
          }
          const value = JSON.parse(event.data) as JSONBody;
          if (value.error || value.type === "error" || value.type === "response.failed") {
            yield encodeSSE(event.event === "message" ? undefined : event.event, value);
            return;
          }
          if (timeline) {
            value.type ??= event.event;
            const translated = timeline.accept(value, attempt > 0);
            answer = timeline.answer;
            unsafe = timeline.unsafe;
            terminal = timeline.terminal;
            if (translated) yield encodeSSE(translated.type, translated);
            if (terminal) return;
            continue;
          }
          id ??= value.id;
          created ??= value.created;
          if (id !== undefined) value.id = id;
          if (created !== undefined) value.created = created;
          for (const choice of value.choices ?? []) {
            // A continuation is generated against a different conversation. Its
            // signed text cannot be replayed as part of the combined assistant turn.
            if (attempt && choice.delta) delete choice.delta.gemini_text_parts;
            if (
              choice.index !== 0 ||
              choice.delta?.tool_calls ||
              choice.delta?.function_call ||
              choice.delta?.refusal ||
              choice.delta?.audio ||
              choice.delta?.images
            )
              unsafe = true;
            if (typeof choice.delta?.content === "string") answer += choice.delta.content;
            if (choice.finish_reason) terminal = true;
          }
          yield encodeSSE(event.event === "message" ? undefined : event.event, value);
        }
        signal.throwIfAborted();
        if (terminal) {
          if (!responses) yield encodeSSE(undefined, "[DONE]");
          return;
        }
        throw new Error("Provider stream ended before completion");
      } catch (error) {
        signal.throwIfAborted();
        if (terminal) {
          if (!responses) yield encodeSSE(undefined, "[DONE]");
          return;
        }
        if (
          (attempt > 0 && error instanceof APIError) ||
          unsafe ||
          attempt >= retries ||
          !interrupted(error)
        )
          throw error;
      }
      if (timeline) for (const event of timeline.continue()) yield encodeSSE(event.type, event);
      await setTimeout(Math.min(1000 * 2 ** attempt, 8000), undefined, { signal });
    }
  }
  const recovered = streamSSE(events(), initial, () => controller.abort());
  recoveryStates.set(recovered, recoveryState);
  return recovered;
}
