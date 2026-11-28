import { executeResponses } from "./responses.js";
import { discardResponse } from "../http.js";
import { requestBody, translatedHeaders } from "./openai.js";
import { parseSSE, encodeSSE } from "./sse.js";
import { checkOptions, imageSource, unsupported, streamResponse } from "./anthropic.js";
import type { Wire, SendNative } from "./anthropic.js";

function nativeBody(body: Wire, preserveToolIDs = false): Wire {
  checkOptions(body, [
    "model",
    "messages",
    "stream",
    "stream_options",
    "max_tokens",
    "max_completion_tokens",
    "temperature",
    "top_p",
    "top_k",
    "stop",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "response_format",
    "reasoning_effort",
    "n",
    "modalities",
    "generationConfig",
  ]);
  const result: Wire = {
    model: body.model,
    stream: !!body.stream,
    contents: [],
    generationConfig: { ...body.generationConfig },
  };
  const system: Wire[] = [];
  const callNames = new Map<string, string>();
  for (const message of body.messages ?? []) {
    if (message.role === "system" || message.role === "developer") {
      if (typeof message.content !== "string") {
        throw new Error("System instructions must be text");
      }
      system.push({ text: message.content });
      continue;
    }
    const parts: Wire[] = [];
    if (message.role === "tool") {
      const name = callNames.get(message.tool_call_id);
      if (!name) {
        throw new Error("Tool response has no matching function call");
      }
      let response: unknown;
      try {
        response = JSON.parse(message.content);
      } catch {
        response = { result: message.content };
      }
      parts.push({
        functionResponse: {
          ...(preserveToolIDs && message.tool_call_id ? { id: message.tool_call_id } : {}),
          name,
          response:
            typeof response === "object" && response !== null && !Array.isArray(response)
              ? response
              : { result: response },
        },
      });
    } else if (typeof message.content === "string") {
      if (message.content) {
        parts.push({ text: message.content });
      }
    } else {
      for (const part of message.content ?? []) {
        if (part.type === "text") {
          parts.push({ text: part.text });
        } else if (part.type === "image_url") {
          const source = imageSource(part.image_url.url);
          parts.push(
            source.type === "base64"
              ? { inlineData: { mimeType: source.media_type, data: source.data } }
              : { fileData: { fileUri: source.url } },
          );
        } else if (part.type === "input_audio") {
          const audio = part.input_audio;
          if (!audio?.data || !audio.format) {
            throw new Error("Audio requires data and format");
          }
          const format = audio.format === "mp3" ? "mpeg" : audio.format;
          parts.push({ inlineData: { mimeType: `audio/${format}`, data: audio.data } });
        } else if (part.type === "file") {
          const file = part.file ?? {};
          if (!file.file_data && !file.file_url) {
            throw new Error("Gemini files require file_data or file_url; file_id is unsupported");
          }
          const source = imageSource(file.file_data ?? file.file_url);
          const types: Record<string, string> = {
            pdf: "application/pdf",
            txt: "text/plain",
            csv: "text/csv",
            json: "application/json",
            md: "text/markdown",
            png: "image/png",
            jpg: "image/jpeg",
            jpeg: "image/jpeg",
            webp: "image/webp",
            mp4: "video/mp4",
            mp3: "audio/mpeg",
            wav: "audio/wav",
          };
          const filename = file.filename ?? (file.file_url ? new URL(file.file_url).pathname : "");
          const mimeType =
            source.type === "base64"
              ? source.media_type
              : (file.mime_type ?? types[String(filename).split(".").at(-1)!.toLowerCase()]);
          if (!mimeType) {
            throw new Error("Gemini file_data requires MIME data URL or recognized filename");
          }
          parts.push(
            file.file_url && source.type !== "base64"
              ? { fileData: { mimeType, fileUri: file.file_url } }
              : {
                  inlineData: {
                    mimeType,
                    data: source.type === "base64" ? source.data : file.file_data,
                  },
                },
          );
        } else if (part.type === "video_url") {
          const source = imageSource(part.video_url?.url ?? "");
          if (source.type !== "base64" || !source.media_type.startsWith("video/")) {
            throw new Error("Gemini video requires inline video data URL");
          }
          parts.push({ inlineData: { mimeType: source.media_type, data: source.data } });
        } else {
          throw new Error(`Unsupported content type: ${part.type}`);
        }
      }
    }
    if (message.gemini_text_parts !== undefined) {
      const textParts = message.gemini_text_parts;
      if (
        message.role !== "assistant" ||
        !Array.isArray(textParts) ||
        !textParts.every(
          (part: Wire) =>
            part &&
            typeof part.text === "string" &&
            Object.keys(part).every((key) => key === "text" || key === "thoughtSignature") &&
            (part.thoughtSignature === undefined || typeof part.thoughtSignature === "string"),
        ) ||
        textParts.map((part: Wire) => part.text).join("") !==
          parts
            .filter((part) => typeof part.text === "string")
            .map((part) => part.text)
            .join("")
      ) {
        throw new Error("Invalid Gemini signed text continuation");
      }
      // A visible text signature belongs to its text segment, not a thought block.
      // Keep media in place: a signed segment must not be moved across a media part.
      const restored: Wire[] = [];
      let textIndex = 0;
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        if (typeof part.text !== "string") {
          restored.push(part);
          continue;
        }
        let run = part.text;
        while (typeof parts[index + 1]?.text === "string") run += parts[++index].text;
        let copied = "";
        while (
          textIndex < textParts.length &&
          (copied.length < run.length || textParts[textIndex].text === "")
        ) {
          const segment = textParts[textIndex++];
          copied += segment.text;
          if (!run.startsWith(copied))
            throw new Error("Gemini signed text crosses a media boundary");
          restored.push({ ...segment });
        }
        if (copied !== run) throw new Error("Invalid Gemini signed text continuation");
      }
      if (!parts.length) restored.push(...textParts.map((part: Wire) => ({ ...part })));
      else if (textIndex !== textParts.length)
        throw new Error("Invalid Gemini signed text continuation");
      parts.splice(0, parts.length, ...restored);
    }
    for (const call of message.tool_calls ?? []) {
      callNames.set(call.id, call.function.name);
      parts.push({
        functionCall: {
          ...(preserveToolIDs && call.id ? { id: call.id } : {}),
          name: call.function.name,
          args: JSON.parse(call.function.arguments),
        },
        ...(call.thought_signature ? { thoughtSignature: call.thought_signature } : {}),
      });
    }
    if (message.reasoning_blocks) {
      for (const part of message.reasoning_blocks) {
        if (part.thought !== true || typeof part.text !== "string") {
          throw new Error("Invalid Gemini reasoning block");
        }
      }
      parts.unshift(...message.reasoning_blocks);
    } else if (message.reasoning_content) {
      parts.unshift({
        thought: true,
        text: message.reasoning_content,
        ...(message.reasoning_signature ? { thoughtSignature: message.reasoning_signature } : {}),
      });
    }
    result.contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
  }
  if (system.length) {
    result.systemInstruction = { parts: system };
  }
  const config = result.generationConfig;
  for (const [from, to] of [
    ["temperature", "temperature"],
    ["top_p", "topP"],
    ["top_k", "topK"],
    ["n", "candidateCount"],
  ]) {
    if (body[from!] !== undefined) {
      config[to!] = body[from!];
    }
  }
  if (body.max_tokens !== undefined || body.max_completion_tokens !== undefined) {
    config.maxOutputTokens = body.max_completion_tokens ?? body.max_tokens;
  }
  if (body.stop !== undefined) {
    config.stopSequences = typeof body.stop === "string" ? [body.stop] : body.stop;
  }
  if (body.modalities) {
    if (body.modalities.some((m: string) => !["text", "image"].includes(m))) {
      throw new Error("Unsupported Gemini output modality");
    }
    config.responseModalities = body.modalities.map((m: string) => m.toUpperCase());
  }
  if (body.reasoning_effort) {
    const effort = body.reasoning_effort;
    if (effort === "auto") {
      config.thinkingConfig = { thinkingBudget: -1, includeThoughts: true };
    } else if (effort === "none") {
      config.thinkingConfig = { thinkingBudget: 0 };
    } else if (/gemini-2\.5/.test(body.model)) {
      const budgets: Record<string, number> = {
        minimal: 512,
        low: 1024,
        medium: 8192,
        high: 24576,
        xhigh: 32768,
        max: 32768,
      };
      if (budgets[effort] === undefined) {
        throw new Error("Unsupported Gemini reasoning effort");
      }
      config.thinkingConfig = { thinkingBudget: budgets[effort], includeThoughts: true };
    } else {
      config.thinkingConfig = { thinkingLevel: effort, includeThoughts: true };
    }
  }
  if (body.response_format && body.response_format.type !== "text") {
    config.responseMimeType = "application/json";
    if (body.response_format.type === "json_schema") {
      config.responseJsonSchema = body.response_format.json_schema.schema;
    } else if (body.response_format.type !== "json_object") {
      throw new Error("Unsupported response format");
    }
  }
  if (body.tools?.length) {
    result.tools = [
      {
        functionDeclarations: body.tools.map((t: Wire) => {
          if (t.type !== "function") {
            throw new Error(`Unsupported tool: ${t.type}`);
          }
          return {
            name: t.function.name,
            description: t.function.description,
            parametersJsonSchema: t.function.parameters ?? { type: "object", properties: {} },
          };
        }),
      },
    ];
  }
  if (body.parallel_tool_calls === false) {
    throw new Error("Gemini cannot guarantee parallel_tool_calls:false");
  }
  if (body.tool_choice !== undefined) {
    result.toolConfig = {
      functionCallingConfig:
        typeof body.tool_choice === "string"
          ? {
              mode:
                body.tool_choice === "none"
                  ? "NONE"
                  : body.tool_choice === "required"
                    ? "ANY"
                    : body.tools?.some((t: Wire) => t.function?.strict)
                      ? "VALIDATED"
                      : "AUTO",
            }
          : { mode: "ANY", allowedFunctionNames: [body.tool_choice.function.name] },
    };
  }
  if (body.tool_choice === undefined && body.tools?.some((t: Wire) => t.function?.strict)) {
    result.toolConfig = { functionCallingConfig: { mode: "VALIDATED" } };
  }
  return result;
}
function usage(value: Wire): Wire {
  const prompt = value.promptTokenCount ?? 0;
  const output = (value.candidatesTokenCount ?? 0) + (value.thoughtsTokenCount ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: value.totalTokenCount ?? prompt + output,
    prompt_tokens_details: { cached_tokens: value.cachedContentTokenCount ?? 0 },
    completion_tokens_details: { reasoning_tokens: value.thoughtsTokenCount ?? 0 },
  };
}
function finish(reason: string, tools: boolean): string {
  return reason === "MAX_TOKENS"
    ? "length"
    : ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST"].includes(reason)
      ? "content_filter"
      : tools
        ? "tool_calls"
        : "stop";
}
function geminiFrames(data: string): Wire[] {
  const parsed: unknown = JSON.parse(data);
  const values = Array.isArray(parsed) ? parsed : [parsed];
  if (values.some((value) => !value || typeof value !== "object" || Array.isArray(value)))
    throw new Error("Invalid Gemini stream envelope");
  return values as Wire[];
}
/** Native protocols also finish at their terminal event, not at socket EOF. */
function nativeStream(
  response: Response,
  signal: AbortSignal,
  interactions = false,
  count = 1,
): Response {
  if (!response.ok || !response.body) return response;
  const cancellation = new AbortController();
  const combined = AbortSignal.any([signal, cancellation.signal]);
  async function* events() {
    const seen = new Set<number>(),
      finished = new Set<number>();
    for await (const event of parseSSE(response.body!, combined)) {
      if (!event.data || event.data === "[DONE]") continue;
      let terminal = false;
      for (const envelope of geminiFrames(event.data)) {
        const value = envelope.response ?? envelope;
        if (envelope.error || value.error) terminal = true;
        if (interactions) {
          const type = value.event_type ?? value.type ?? event.event;
          if (["interaction.completed", "interaction.failed", "finish", "error"].includes(type))
            terminal = true;
        } else {
          if (!value.candidates?.length && value.promptFeedback?.blockReason) terminal = true;
          for (const [position, candidate] of (value.candidates ?? []).entries()) {
            const index = candidate.index ?? position;
            seen.add(index);
            if (candidate.finishReason) finished.add(index);
          }
        }
      }
      yield encodeSSE(event.event === "message" ? undefined : event.event, event.data);
      if (
        terminal ||
        (!interactions && finished.size >= count && [...seen].every((index) => finished.has(index)))
      )
        return;
    }
    throw new Error(`${interactions ? "Interactions" : "Gemini"} stream ended before completion`);
  }
  return streamResponse(events(), response, () => cancellation.abort());
}
interface GeminiMessageState {
  lastKind?: "text" | "thought" | "tool" | "other";
  lastCall?: Wire;
  signatureClosed?: boolean;
  segmentHasText?: boolean;
  seenSignatures?: Set<string>;
  callsByID?: Map<string, Wire>;
  pendingSignature?: { signature: string; kind?: "text" | "thought" };
  nextToolIndex: number;
}
function message(
  parts: Wire[],
  streaming = false,
  state: GeminiMessageState = { nextToolIndex: 0 },
  terminal = !streaming,
): Wire {
  const reasoningBlocks: Wire[] = [],
    textParts: Wire[] = [],
    calls: Wire[] = [];
  const seen = (state.seenSignatures ??= new Set<string>());
  const flushPrefix = () => {
    const pending = state.pendingSignature;
    if (!pending || !state.segmentHasText || pending.kind !== state.lastKind) return;
    const segments = pending.kind === "thought" ? reasoningBlocks : textParts;
    const last = segments.at(-1);
    if (last && !last.thoughtSignature) last.thoughtSignature = pending.signature;
    else
      segments.push({
        text: "",
        ...(pending.kind === "thought" ? { thought: true } : {}),
        thoughtSignature: pending.signature,
      });
    seen.add(pending.signature);
    state.pendingSignature = undefined;
    state.signatureClosed = true;
  };
  for (const source of parts) {
    const part = { ...source };
    const semanticKind = part.functionCall
      ? "tool"
      : part.text
        ? part.thought
          ? "thought"
          : "text"
        : undefined;
    if (semanticKind) {
      const pending = state.pendingSignature;
      if (pending) {
        if (state.lastKind !== semanticKind || part.thoughtSignature) flushPrefix();
        if (pending.kind && pending.kind !== semanticKind) state.pendingSignature = undefined;
        if (state.pendingSignature && (!pending.kind || pending.kind === semanticKind)) {
          if (semanticKind === "tool") {
            part.thoughtSignature ??= pending.signature;
            state.pendingSignature = undefined;
          } else if (part.thoughtSignature) state.pendingSignature = undefined;
          else pending.kind = semanticKind;
        }
      }
    }
    if (part.functionCall) {
      const { id, name, args } = part.functionCall;
      const argumentsJSON = JSON.stringify(args ?? {});
      const callsByID = typeof id === "string" && id ? (state.callsByID ??= new Map()) : undefined;
      const previous = callsByID?.get(id);
      state.lastKind = "tool";
      state.segmentHasText = false;
      if (
        previous &&
        previous.function.name === name &&
        previous.function.arguments === argumentsJSON
      ) {
        state.lastCall = previous;
        if (part.thoughtSignature && !previous.thought_signature) {
          previous.thought_signature = part.thoughtSignature;
          seen.add(part.thoughtSignature);
          if (!calls.includes(previous))
            calls.push({ index: previous.index, thought_signature: part.thoughtSignature });
        }
        continue;
      }
      const call = {
        ...(streaming ? { index: state.nextToolIndex++ } : {}),
        id: id ?? "call_" + crypto.randomUUID(),
        type: "function",
        function: { name, arguments: argumentsJSON },
        ...(part.thoughtSignature ? { thought_signature: part.thoughtSignature } : {}),
      };
      calls.push(call);
      callsByID?.set(id, call);
      state.lastCall = call;
      if (part.thoughtSignature) seen.add(part.thoughtSignature);
      continue;
    }
    const signatureOnly =
      typeof part.thoughtSignature === "string" &&
      !part.text &&
      !part.inlineData &&
      !part.fileData &&
      !part.functionResponse;
    if (signatureOnly) {
      if (seen.has(part.thoughtSignature)) continue;
      const kind = part.thought ? "thought" : state.lastKind;
      // A detached signature closes the preceding segment. It does not open a
      // new tool call or turn visible answer text into a thought.
      if (kind === "tool" && state.lastCall) {
        if (state.lastCall.thought_signature) continue;
        state.lastCall.thought_signature = part.thoughtSignature;
        seen.add(part.thoughtSignature);
        if (streaming)
          calls.push({ index: state.lastCall.index, thought_signature: part.thoughtSignature });
        continue;
      }
      if (kind === "thought" || kind === "text") {
        if (kind === state.lastKind && state.signatureClosed) continue;
        if (kind !== state.lastKind || !state.segmentHasText) {
          state.pendingSignature = { signature: part.thoughtSignature, kind };
          continue;
        }
        seen.add(part.thoughtSignature);
        state.signatureClosed = true;
        const segments = kind === "thought" ? reasoningBlocks : textParts;
        const last = segments.at(-1);
        if (last && !last.thoughtSignature) {
          last.thoughtSignature = part.thoughtSignature;
          continue;
        }
        part.text = "";
        if (kind === "thought") part.thought = true;
      } else {
        state.pendingSignature = { signature: part.thoughtSignature };
        continue;
      }
    }
    if (typeof part.text === "string") {
      if (part.text) {
        state.lastKind = part.thought ? "thought" : "text";
        state.signatureClosed = !!part.thoughtSignature;
        state.segmentHasText = true;
        if (part.thoughtSignature) seen.add(part.thoughtSignature);
      }
      if (part.thought) reasoningBlocks.push(part);
      else
        textParts.push({
          text: part.text,
          ...(typeof part.thoughtSignature === "string"
            ? { thoughtSignature: part.thoughtSignature }
            : {}),
        });
    } else if (part.inlineData || part.fileData || part.functionResponse) {
      flushPrefix();
      state.pendingSignature = undefined;
      state.segmentHasText = false;
      state.signatureClosed = false;
      state.lastKind = "other";
    }
  }
  if (terminal) flushPrefix();
  const text = textParts.map((part) => part.text).join("");
  const reasoning = reasoningBlocks.map((part) => part.text ?? "").join("");
  const images = parts
    .filter((p) => p.inlineData)
    .map((p) => ({
      type: "image_url",
      image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` },
    }));
  return {
    role: "assistant",
    content: text || null,
    ...((streaming && textParts.length) || textParts.some((p) => p.thoughtSignature)
      ? { gemini_text_parts: textParts }
      : {}),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(reasoningBlocks.length
      ? {
          reasoning_blocks: reasoningBlocks,
          ...(reasoningBlocks.length === 1 && reasoningBlocks[0].thoughtSignature
            ? { reasoning_signature: reasoningBlocks[0].thoughtSignature }
            : {}),
        }
      : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
    ...(images.length ? { images } : {}),
  };
}
function hasReplayCarriers(body: Wire): boolean {
  return body.messages?.some(
    (message: Wire) =>
      message.reasoning_blocks || message.reasoning_signature || message.gemini_text_parts,
  );
}
async function convert(
  body: Wire,
  sendNative: SendNative,
  signal: AbortSignal,
  sendChat?: SendNative,
  preserveToolIDs = false,
): Promise<Response> {
  let native: Wire;
  try {
    native = nativeBody(body, preserveToolIDs);
  } catch (error) {
    return unsupported((error as Error).message);
  }
  const cancellation = new AbortController();
  signal = AbortSignal.any([signal, cancellation.signal]);
  // These public replay carriers are SDK extensions to the pinned Chat format.
  const replayCarriers = hasReplayCarriers(body);
  const response =
    sendChat && !replayCarriers && !String(body.model).startsWith("imagen-")
      ? await sendChat(body, signal)
      : await sendNative(native, signal);
  const candidateCount = body.n ?? native.generationConfig?.candidateCount ?? 1;
  if (!response.ok) {
    return response;
  }
  if (!body.stream) {
    let envelope: Wire;
    try {
      envelope = await response.json();
    } catch {
      return Response.json({ error: { message: "Gemini returned invalid JSON" } }, { status: 502 });
    }
    const value = envelope?.response ?? envelope;
    if (
      !value ||
      typeof value !== "object" ||
      (!Array.isArray(value.candidates) && !value.error && !value.promptFeedback?.blockReason)
    ) {
      return Response.json(
        { error: { message: "Gemini returned an invalid response" } },
        { status: 502 },
      );
    }
    if (value.error) {
      return Response.json({ error: value.error }, { status: 502 });
    }
    const candidates = value.candidates ?? [];
    if (Array.isArray(candidates) && !candidates.length && value.promptFeedback?.blockReason) {
      return Response.json(
        {
          error: {
            message: `Gemini blocked prompt: ${value.promptFeedback.blockReason}`,
            code: "content_filter",
          },
        },
        { status: 400 },
      );
    }
    if (
      !Array.isArray(candidates) ||
      !candidates.length ||
      !candidates.every((candidate: unknown) => {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
        const content = (candidate as Wire).content;
        return (
          content === undefined ||
          (content !== null &&
            typeof content === "object" &&
            !Array.isArray(content) &&
            (content.parts === undefined ||
              (Array.isArray(content.parts) &&
                content.parts.every(
                  (part: unknown) =>
                    part !== null && typeof part === "object" && !Array.isArray(part),
                ))))
        );
      })
    )
      return Response.json(
        { error: { message: "Gemini returned invalid candidates" } },
        { status: 502 },
      );
    return Response.json(
      {
        id: value.responseId ?? "chatcmpl-" + crypto.randomUUID(),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: value.modelVersion ?? body.model,
        choices: candidates.map((candidate: Wire, index: number) => {
          const msg = message(candidate.content?.parts ?? []);
          return {
            index: candidate.index ?? index,
            message: msg,
            finish_reason: finish(candidate.finishReason, !!msg.tool_calls),
          };
        }),
        usage: usage(value.usageMetadata ?? {}),
      },
      { status: response.status, headers: translatedHeaders(response) },
    );
  }
  if (!response.body) {
    throw new Error("Upstream returned an empty stream");
  }
  async function* events(): AsyncGenerator<Uint8Array> {
    let id = "chatcmpl-" + crypto.randomUUID();
    const candidateStates = new Map<number, GeminiMessageState>();
    const hasTools = new Set<number>();
    const announced = new Set<number>();
    const finished = new Set<number>();
    for await (const event of parseSSE(response.body!, signal)) {
      if (!event.data || event.data === "[DONE]") {
        continue;
      }
      for (const envelope of geminiFrames(event.data)) {
        const value = envelope.response ?? envelope;
        id = value.responseId ?? id;
        if (envelope.error || value.error) {
          yield encodeSSE(undefined, { error: envelope.error || value.error });
          return;
        }
        if (!value.candidates?.length && value.promptFeedback?.blockReason) {
          yield encodeSSE(undefined, {
            error: {
              message: `Gemini blocked prompt: ${value.promptFeedback.blockReason}`,
              code: "content_filter",
            },
          });
          return;
        }
        const choices: Wire[] = [];
        for (const [position, candidate] of (value.candidates ?? []).entries()) {
          const index = candidate.index ?? position;
          const delta: Wire = {};
          if (candidate.finishReason) finished.add(index);
          if (!announced.has(index)) {
            delta.role = "assistant";
            announced.add(index);
          }
          const state = candidateStates.get(index) ?? { nextToolIndex: 0 };
          candidateStates.set(index, state);
          const msg = message(
            candidate.content?.parts ?? [],
            true,
            state,
            !!candidate.finishReason,
          );
          if (msg.content !== null) {
            delta.content = msg.content;
          }
          if (msg.reasoning_content) {
            delta.reasoning_content = msg.reasoning_content;
          }
          if (msg.reasoning_signature) {
            delta.reasoning_signature = msg.reasoning_signature;
          }
          if (msg.reasoning_blocks) {
            delta.reasoning_blocks = msg.reasoning_blocks;
          }
          if (msg.gemini_text_parts) {
            delta.gemini_text_parts = msg.gemini_text_parts;
          }
          if (msg.images) {
            delta.images = msg.images;
          }
          if (msg.tool_calls) {
            hasTools.add(index);
            delta.tool_calls = msg.tool_calls;
          }
          choices.push({
            index,
            delta,
            finish_reason: candidate.finishReason
              ? finish(candidate.finishReason, hasTools.has(index))
              : null,
          });
        }
        yield encodeSSE(undefined, {
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: value.modelVersion ?? body.model,
          choices,
          ...(body.stream_options?.include_usage && value.usageMetadata
            ? { usage: usage(value.usageMetadata) }
            : {}),
        });
      }
      if (finished.size >= candidateCount && [...announced].every((index) => finished.has(index)))
        break;
    }
    if (finished.size < candidateCount || [...announced].some((index) => !finished.has(index))) {
      throw new Error("Gemini stream ended before completion");
    }
    yield encodeSSE(undefined, "[DONE]");
  }
  return streamResponse(events(), response, () => cancellation.abort());
}

async function tokenCount(response: Response): Promise<number | undefined> {
  try {
    const value = (await response.json()) as Wire | null;
    const tokens: unknown = (value?.response ?? value)?.totalTokens;
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) return tokens;
  } catch {
    // A successful upstream status can still carry an empty or malformed body.
  }
}

export async function executeGemini(
  request: Request,
  sendNative: SendNative,
  allowCompact = false,
  sendChat?: SendNative,
  preserveToolIDs = false,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST") return unsupported("Unsupported Gemini method", 405);
  const native =
    /^\/(?:v1|v1beta)\/models\/([^/]+):(generateContent|streamGenerateContent|countTokens)$/.exec(
      path,
    );
  if (path === "/v1/responses" || (allowCompact && path === "/v1/responses/compact")) {
    return executeResponses(
      request,
      (body, signal) => convert(body, sendNative, signal, sendChat, preserveToolIDs),
      allowCompact,
    );
  }
  if (
    !native &&
    ![
      "/v1/chat/completions",
      "/v1/chat/completions/count_tokens",
      "/v1/messages/count_tokens",
    ].includes(path)
  )
    return unsupported("Unsupported Gemini endpoint", 404);
  const body = await requestBody(request);
  if (body instanceof Response) return body;
  if (native) {
    const response = await sendNative(
      {
        ...body,
        model: decodeURIComponent(native[1]!),
        stream: native[2] === "streamGenerateContent",
      },
      request.signal,
      native[2] === "countTokens" ? "count" : undefined,
    );
    if (native[2] === "countTokens" && response.ok) {
      if ((await tokenCount(response.clone())) === undefined) {
        void discardResponse(response);
        return unsupported("Invalid upstream token count", 502);
      }
    }
    return native[2] === "streamGenerateContent"
      ? nativeStream(
          response,
          request.signal,
          false,
          body.generationConfig?.candidateCount ?? body.generation_config?.candidate_count ?? 1,
        )
      : response;
  }
  if (path.endsWith("/count_tokens")) {
    let translated: Wire;
    try {
      translated = nativeBody(body, preserveToolIDs);
    } catch (error) {
      return unsupported(error instanceof Error ? error.message : "Invalid count request");
    }
    delete translated.stream;
    delete translated.generationConfig;
    const response =
      sendChat && !hasReplayCarriers(body)
        ? await sendChat(body, request.signal, "count")
        : await sendNative(translated, request.signal, "count");
    if (!response.ok) return response;
    const tokens = await tokenCount(response);
    if (tokens === undefined) return unsupported("Invalid upstream token count", 502);
    return Response.json(
      { input_tokens: tokens, estimated: false },
      { headers: translatedHeaders(response) },
    );
  }
  return convert(body, sendNative, request.signal, sendChat, preserveToolIDs);
}

function interactionsBody(body: Wire): Wire {
  // Reuse validation and tool/image parsing, then translate the resulting wire values.
  if (body.generationConfig) {
    throw new Error("Interactions requires OpenAI generation options instead of generationConfig");
  }
  if (body.tools?.some((tool: Wire) => tool.function?.strict)) {
    throw new Error("Interactions cannot enforce strict function schemas");
  }
  const gemini = nativeBody(body);
  const result: Wire = { model: body.model, stream: !!body.stream, input: [] };
  if (gemini.systemInstruction) {
    result.system_instruction = gemini.systemInstruction.parts.map((p: Wire) => p.text).join("\n");
  }
  const config: Wire = {};
  for (const [from, to] of [
    ["temperature", "temperature"],
    ["topP", "top_p"],
    ["topK", "top_k"],
    ["maxOutputTokens", "max_output_tokens"],
    ["candidateCount", "candidate_count"],
    ["stopSequences", "stop_sequences"],
  ]) {
    if (gemini.generationConfig[from!] !== undefined) {
      config[to!] = gemini.generationConfig[from!];
    }
  }
  if (body.reasoning_effort) {
    config.thinking_level = body.reasoning_effort;
  }
  if (body.tool_choice) {
    config.tool_choice =
      typeof body.tool_choice === "string"
        ? body.tool_choice
        : { type: "function", name: body.tool_choice.function.name };
  }
  if (Object.keys(config).length) {
    result.generation_config = config;
  }
  if (body.response_format) {
    result.response_format = body.response_format;
  }
  if (body.modalities) {
    result.response_modalities = body.modalities;
  }
  if (body.tools) {
    result.tools = body.tools.map((t: Wire) => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }));
  }
  for (const msg of body.messages ?? []) {
    if (["system", "developer"].includes(msg.role)) {
      continue;
    }
    if (msg.role === "tool") {
      result.input.push({
        type: "function_result",
        call_id: msg.tool_call_id,
        result: msg.content,
      });
      continue;
    }
    if (
      msg.reasoning_blocks ||
      msg.reasoning_signature ||
      msg.gemini_text_parts ||
      msg.tool_calls?.some((call: Wire) => call.thought_signature)
    ) {
      throw new Error("Interactions cannot replay GenerateContent native signatures");
    }
    if (msg.reasoning_content) {
      result.input.push({
        type: "thought",
        content: [{ type: "text", text: msg.reasoning_content }],
      });
    }
    const content: Wire[] = [];
    if (typeof msg.content === "string") {
      content.push({ type: "text", text: msg.content });
    } else {
      for (const p of msg.content ?? []) {
        if (p.type === "text") {
          content.push({ type: "text", text: p.text });
        } else if (p.type === "image_url") {
          const source = imageSource(p.image_url.url);
          content.push(
            source.type === "base64"
              ? { type: "image", mime_type: source.media_type, data: source.data }
              : { type: "image", uri: source.url },
          );
        } else if (p.type === "input_audio") {
          content.push({
            type: "audio",
            mime_type: `audio/${p.input_audio.format === "mp3" ? "mpeg" : p.input_audio.format}`,
            data: p.input_audio.data,
          });
        } else if (p.type === "video_url") {
          const source = imageSource(p.video_url.url);
          content.push({ type: "video", mime_type: source.media_type, data: source.data });
        } else if (p.type === "file") {
          const source = imageSource(p.file.file_data);
          if (source.type !== "base64") {
            throw new Error("Interactions files require MIME data URL");
          }
          content.push({ type: "document", mime_type: source.media_type, data: source.data });
        } else {
          throw new Error(`Unsupported Interactions content type: ${p.type}`);
        }
      }
    }
    if (content.length) {
      result.input.push({
        type: msg.role === "assistant" ? "model_output" : "user_input",
        content,
      });
    }
    for (const call of msg.tool_calls ?? []) {
      result.input.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: JSON.parse(call.function.arguments),
      });
    }
  }
  return result;
}
function interactionUsage(value: Wire): Wire {
  const input = value.total_input_tokens ?? value.input_tokens ?? 0;
  const output = value.total_output_tokens ?? value.output_tokens ?? 0;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: value.total_tokens ?? input + output,
    prompt_tokens_details: { cached_tokens: value.total_cached_tokens ?? value.cached_tokens ?? 0 },
    completion_tokens_details: {
      reasoning_tokens: value.total_thought_tokens ?? value.reasoning_tokens ?? 0,
    },
  };
}
function interactionUsageFrom(root: Wire): Wire {
  return interactionUsage(
    root.interaction?.usage ??
      root.usage ??
      root.metadata?.total_usage ??
      root.metadata?.usage ??
      root.interaction?.metadata?.total_usage ??
      root.interaction?.metadata?.usage ??
      {},
  );
}
function interactionFinish(root: Wire, tools: boolean): string {
  const value = root.interaction ?? root;
  const reason = value.finish_reason || root.finish_reason;
  if (reason === "content_filter") return "content_filter";
  if ((value.status || root.status) === "incomplete" || ["length", "max_tokens"].includes(reason))
    return "length";
  return tools ? "tool_calls" : "stop";
}
async function convertInteractions(
  body: Wire,
  sendNative: SendNative,
  signal: AbortSignal,
): Promise<Response> {
  let native: Wire;
  try {
    native = interactionsBody(body);
  } catch (error) {
    return unsupported((error as Error).message);
  }
  const cancellation = new AbortController();
  signal = AbortSignal.any([signal, cancellation.signal]);
  const response = await sendNative(native, signal);
  if (!response.ok) {
    return response;
  }
  if (!body.stream) {
    let root: Wire;
    try {
      root = await response.json();
    } catch {
      return Response.json(
        { error: { message: "Interactions returned invalid JSON" } },
        { status: 502 },
      );
    }
    const value = root?.interaction ?? root;
    const output = value?.steps ?? value?.outputs ?? value?.output;
    if (!Array.isArray(output)) {
      return Response.json(
        { error: { message: "Interactions returned an invalid response" } },
        { status: 502 },
      );
    }
    if (
      !output.every((step: unknown) => {
        if (!step || typeof step !== "object" || Array.isArray(step)) return false;
        const content = (step as Wire).content;
        return (
          content === undefined ||
          typeof content === "string" ||
          (Array.isArray(content) &&
            content.every(
              (part: unknown) => part !== null && typeof part === "object" && !Array.isArray(part),
            ))
        );
      })
    )
      return Response.json(
        { error: { message: "Interactions returned invalid steps" } },
        { status: 502 },
      );
    const tools: Wire[] = [];
    let text = "";
    let reasoning = "";
    for (const step of output) {
      if (step.type === "function_call") {
        tools.push({
          id: step.call_id ?? step.id,
          type: "function",
          function: {
            name: step.name,
            arguments:
              typeof step.arguments === "string"
                ? step.arguments
                : JSON.stringify(step.arguments ?? {}),
          },
        });
      } else {
        const parts =
          typeof step.content === "string" ? [{ text: step.content }] : (step.content ?? []);
        const joined = parts.map((p: Wire) => p.text ?? "").join("");
        if (step.type === "thought") {
          reasoning += joined;
        } else {
          text += joined;
        }
      }
    }
    return Response.json(
      {
        id: value.id,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: value.model ?? body.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: text || null,
              ...(tools.length ? { tool_calls: tools } : {}),
              ...(reasoning ? { reasoning_content: reasoning } : {}),
            },
            finish_reason: interactionFinish(root, tools.length > 0),
          },
        ],
        usage: interactionUsageFrom(root),
      },
      { status: response.status, headers: translatedHeaders(response) },
    );
  }
  if (!response.body) {
    throw new Error("Upstream returned an empty stream");
  }
  async function* events(): AsyncGenerator<Uint8Array> {
    let id = "chatcmpl-" + crypto.randomUUID();
    const indexes = new Map<number, number>();
    let nextTool = 0;
    let completed = false;
    const chunk = (delta: Wire, reason: string | null = null, extra: Wire = {}) =>
      encodeSSE(undefined, {
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: reason }],
        ...extra,
      });
    for await (const event of parseSSE(response.body!, signal)) {
      if (!event.data || event.data === "[DONE]") {
        continue;
      }
      const value = JSON.parse(event.data) as Wire;
      const type = value.event_type ?? event.event;
      if (type === "interaction.created") {
        id = value.interaction?.id ?? id;
        yield chunk({ role: "assistant", content: "" });
      }
      if (type === "step.start" && value.step?.type === "function_call") {
        const index = nextTool++;
        indexes.set(value.index, index);
        const call = value.step;
        yield chunk({
          tool_calls: [
            {
              index,
              id: call.call_id ?? call.id,
              type: "function",
              function: {
                name: call.name,
                arguments:
                  call.arguments && Object.keys(call.arguments).length
                    ? JSON.stringify(call.arguments)
                    : "",
              },
            },
          ],
        });
      }
      if (type === "step.delta") {
        const delta = value.delta ?? {};
        if (delta.type === "arguments_delta") {
          yield chunk({
            tool_calls: [
              { index: indexes.get(value.index), function: { arguments: delta.arguments } },
            ],
          });
        } else if (delta.type === "thought_summary") {
          yield chunk({ reasoning_content: delta.content?.text ?? delta.text ?? "" });
        } else if (delta.text !== undefined) {
          yield chunk({ content: delta.text });
        }
      }
      if (type === "interaction.completed" || type === "finish") {
        completed = true;
        yield chunk(
          {},
          interactionFinish(value, indexes.size > 0),
          body.stream_options?.include_usage ? { usage: interactionUsageFrom(value) } : {},
        );
        break;
      }
      if (type === "interaction.failed" || type === "response.failed" || type === "error") {
        yield encodeSSE(undefined, {
          error: value.error ?? value.interaction?.error ?? { message: "Interaction failed" },
        });
        return;
      }
    }
    if (!completed) throw new Error("Interactions stream ended before completion");
    yield encodeSSE(undefined, "[DONE]");
  }
  return streamResponse(events(), response, () => cancellation.abort());
}
export async function executeInteractions(
  request: Request,
  sendNative: SendNative,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST") return unsupported("Unsupported Interactions method", 405);
  if (path === "/v1/responses")
    return executeResponses(request, (body, signal) =>
      convertInteractions(body, sendNative, signal),
    );
  if (
    ![
      "/v1beta/interactions",
      "/v1beta1/interactions",
      "/v1/interactions",
      "/v1/chat/completions",
    ].includes(path)
  )
    return unsupported("Unsupported Interactions endpoint", 404);
  const body = await requestBody(request);
  if (body instanceof Response) return body;
  if (path !== "/v1/chat/completions") {
    const response = await sendNative(body, request.signal);
    return body.stream ? nativeStream(response, request.signal, true) : response;
  }
  return convertInteractions(body, sendNative, request.signal);
}

/** The Antigravity Claude/image backend streams even for a non-stream caller. */
export async function collectGeminiStream(
  response: Response,
  signal: AbortSignal,
  candidateCount = 1,
): Promise<Response> {
  if (!response.body) throw new Error("Gemini stream has no body");
  const candidates = new Map<number, Wire>();
  let result: Wire = {},
    envelope: Wire = {},
    wrapped = false;
  for await (const event of parseSSE(response.body, signal)) {
    if (event.data === "[DONE]") continue;
    for (const value of geminiFrames(event.data)) {
      const native = value.response ?? value;
      if (value.error || native.error)
        return Response.json(
          { error: value.error || native.error },
          { status: 502, headers: translatedHeaders(response) },
        );
      if (!native.candidates?.length && native.promptFeedback?.blockReason)
        return Response.json(
          {
            error: {
              message: `Gemini blocked prompt: ${native.promptFeedback.blockReason}`,
              code: "content_filter",
            },
          },
          { status: 400, headers: translatedHeaders(response) },
        );
      wrapped ||= !!value.response;
      envelope = { ...envelope, ...value };
      result = { ...result, ...native };
      for (const [position, candidate] of (native.candidates ?? []).entries()) {
        const index = candidate.index ?? position;
        const prior = candidates.get(index);
        const parts = [...(prior?.content?.parts ?? [])];
        for (const part of candidate.content?.parts ?? []) {
          const last = parts.at(-1);
          if (
            typeof part.text === "string" &&
            last &&
            typeof last.text === "string" &&
            !!part.thought === !!last.thought &&
            !last.thoughtSignature
          ) {
            const text = last.text + part.text;
            Object.assign(last, part, { text });
          } else parts.push({ ...part });
        }
        candidates.set(index, {
          ...prior,
          ...candidate,
          content: { ...prior?.content, ...candidate.content, parts },
        });
      }
    }
    if (
      candidates.size >= candidateCount &&
      [...candidates.values()].every((candidate) => candidate.finishReason)
    )
      break;
  }
  if (
    candidates.size < candidateCount ||
    [...candidates.values()].some((candidate) => !candidate.finishReason)
  ) {
    throw new Error("Gemini stream ended before completion");
  }
  result.candidates = [...candidates.values()];
  return Response.json(wrapped ? { ...envelope, response: result } : result, {
    headers: translatedHeaders(response),
  });
}

export function geminiCountBody(model: string, payload: Wire): Wire {
  if (
    payload.generateContentRequest ||
    !["systemInstruction", "tools", "toolConfig"].some((key) => key in payload)
  )
    return payload;
  return { generateContentRequest: { ...payload, model: `models/${model}` } };
}
