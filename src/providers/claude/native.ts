import type { PreparedClaude } from "../../native.js";
import { translatedHeaders } from "../../protocols/openai.js";
import { encodeSSE, parseSSE, streamSSE } from "../../protocols/sse.js";

type Wire = Record<string, any>;
function validateMessageStart(message: Wire | undefined): asserts message is Wire {
  if (
    typeof message?.id !== "string" ||
    !message.id.trim() ||
    typeof message?.model !== "string" ||
    !message.model.trim()
  )
    throw new Error("Invalid upstream Anthropic message_start: missing id or model");
}
function restore(value: Wire, aliases: Record<string, string>) {
  const block = value.content_block;
  if (block?.type === "tool_use" && aliases[block.name]) block.name = aliases[block.name];
  for (const part of value.content ?? [])
    if (part.type === "tool_use" && aliases[part.name]) part.name = aliases[part.name];
  return value;
}
/** Decode the original executor's upstream SSE for SDK nonstream callers and restore aliases. */
export async function claudeResponse(
  response: Response,
  prepared: PreparedClaude,
  stream: boolean,
  signal: AbortSignal,
): Promise<Response> {
  if (!response.ok || !response.body) return response;
  const aliases = prepared.aliases ?? {};
  const contentType = response.headers.get("content-type") ?? "";
  const sse =
    contentType.includes("text/event-stream") ||
    (prepared.stream && !contentType.includes("application/json"));
  if (!sse) {
    const message = restore((await response.json()) as Wire, aliases);
    if (message.stop_reason && typeof message.id === "string")
      prepared.complete?.(message.id, response.headers.get("request-id") ?? "");
    return Response.json(message, {
      status: response.status,
      headers: translatedHeaders(response),
    });
  }
  if (stream) {
    const cancellation = new AbortController();
    const combined = AbortSignal.any([signal, cancellation.signal]);
    let messageId = "";
    let started = false;
    let stopped = false;
    async function* events() {
      for await (const event of parseSSE(response.body!, combined)) {
        if (event.data === "[DONE]") {
          throw new Error("Upstream Anthropic stream ended before completion");
        }
        const value = restore(JSON.parse(event.data), aliases);
        if (value.type === "message_start") {
          const message = value.message;
          validateMessageStart(message);
          messageId = message.id;
          started = true;
        }
        if (value.type === "message_delta" && typeof value.delta?.stop_reason === "string")
          stopped = Boolean(value.delta.stop_reason.trim());
        if (value.type === "message_stop") {
          if (!started || !stopped) throw new Error("Invalid upstream Anthropic completion");
          prepared.complete?.(messageId, response.headers.get("request-id") ?? "");
        }
        yield encodeSSE(event.event === "message" ? undefined : event.event, value);
        if (value.type === "message_stop" || value.type === "error") return;
      }
      throw new Error("Upstream Anthropic stream ended before completion");
    }
    return streamSSE(events(), response, () => cancellation.abort());
  }
  let message: Wire | undefined;
  const blocks = new Map<number, Wire>();
  const argumentsByIndex = new Map<number, string>();
  for await (const event of parseSSE(response.body, signal)) {
    if (event.data === "[DONE]") continue;
    const value = restore(JSON.parse(event.data), aliases);
    if (value.type === "error")
      return Response.json(value, { status: 502, headers: translatedHeaders(response) });
    if (value.type === "message_start") {
      validateMessageStart(value.message);
      message = { ...value.message, content: [] };
      continue;
    }
    if (value.type === "content_block_start") {
      blocks.set(value.index, { ...value.content_block });
      continue;
    }
    if (value.type === "content_block_delta") {
      const block = blocks.get(value.index);
      if (!block) throw new Error("Claude delta arrived before content block");
      const d = value.delta;
      if (d.type === "text_delta") block.text = (block.text ?? "") + d.text;
      else if (d.type === "thinking_delta") block.thinking = (block.thinking ?? "") + d.thinking;
      else if (d.type === "citations_delta") (block.citations ??= []).push(d.citation);
      else if (d.type === "signature_delta")
        block.signature = (block.signature ?? "") + d.signature;
      else if (d.type === "input_json_delta")
        argumentsByIndex.set(
          value.index,
          (argumentsByIndex.get(value.index) ?? "") + d.partial_json,
        );
    }
    if (value.type === "message_delta" && message) {
      Object.assign(message, value.delta);
      message.usage = { ...message.usage, ...value.usage };
    }
    if (value.type === "message_stop") {
      if (!message || typeof message.stop_reason !== "string" || !message.stop_reason.trim())
        throw new Error("Invalid upstream Anthropic completion");
      for (const [index, args] of argumentsByIndex) blocks.get(index)!.input = JSON.parse(args);
      message.content = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
      prepared.complete?.(message.id, response.headers.get("request-id") ?? "");
      return Response.json(message, {
        status: response.status,
        headers: translatedHeaders(response),
      });
    }
  }
  throw new Error("Upstream Anthropic stream ended before completion");
}
