import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CredentialState } from "./providers/contract.js";
import type { ReplayOptions } from "./types.js";
import { encodeSSE, parseSSE, streamSSE } from "./protocols/sse.js";
import { translatedHeaders } from "./protocols/openai.js";
import { ToolCallIndexes } from "./protocols/tool-call-index.js";
import { wasStreamRecovered } from "./stream-recovery.js";
import { withoutRecoveredTextSignatures } from "./protocols/responses-recovery.js";

type Wire = Record<string, any>;
type Kind = "chat" | "responses" | "messages" | "gemini" | "interactions";
interface RecordValue {
  version: 1;
  expires: number;
  history: any[];
}
const limit = 4 * 1024 * 1024;
const hiddenKeys = new Set([
  "reasoning_content",
  "reasoning_blocks",
  "reasoning_signature",
  "reasoning_items",
  "thought_signature",
  "thoughtSignature",
  "encrypted_content",
  "gemini_text_parts",
]);
const hidden = (v: any) =>
  v &&
  typeof v === "object" &&
  (["reasoning", "thinking", "redacted_thinking", "thought"].includes(v.type) ||
    v.thought === true);
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}
function visible(value: any): any {
  if (hidden(value)) return undefined;
  if (Array.isArray(value)) return value.map(visible).filter((v) => v !== undefined);
  if (!value || typeof value !== "object") return value;
  const out: Wire = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    if (hiddenKeys.has(key) && value.type !== "compaction") continue;
    if (
      ["status", "annotations"].includes(key) &&
      ["message", "output_text", "function_call"].includes(value.type)
    )
      continue;
    if (key === "id" && (value.type === "message" || value.role === "assistant")) continue;
    if (key === "type" && value.type === "message") continue;
    // Tool data is opaque application input, not protocol metadata.
    const child = ["args", "input", "response", "parameters", "arguments"].includes(key)
      ? canonical(value[key])
      : visible(value[key]);
    if (child !== undefined)
      out[key] = key === "type" && ["input_text", "output_text"].includes(child) ? "text" : child;
  }
  return out;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Fill only missing reasoning/signature fields. Caller-supplied state wins. */
function restore(current: any, cached: any): any {
  if (Array.isArray(current) && Array.isArray(cached)) {
    const out: any[] = [];
    let index = 0;
    for (const item of cached) {
      if (hidden(item)) {
        if (hidden(current[index])) out.push(current[index++]);
        else out.push(item);
      } else {
        while (hidden(current[index])) out.push(current[index++]);
        if (index < current.length) out.push(restore(current[index++], item));
      }
    }
    return [...out, ...current.slice(index)];
  }
  if (
    current &&
    cached &&
    typeof current === "object" &&
    typeof cached === "object" &&
    !Array.isArray(current) &&
    !Array.isArray(cached)
  ) {
    const out = { ...current };
    for (const [key, value] of Object.entries(cached)) {
      if (hiddenKeys.has(key)) {
        if (out[key] === undefined) out[key] = value;
      } else if (key in out) out[key] = restore(out[key], value);
    }
    return out;
  }
  return current;
}
export class ReplayError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}
export class ConversationReplay {
  private directory: string;
  private ttl: number;
  private maximum: number;
  private swept = 0;
  constructor(options: ReplayOptions = {}) {
    this.directory =
      options.directory ??
      join(
        process.env.XDG_DATA_HOME ??
          (process.platform === "win32"
            ? (process.env.LOCALAPPDATA ?? homedir())
            : join(homedir(), ".local", "share")),
        "ai-auth-login",
        "replay",
      );
    this.ttl = options.ttlMs ?? 3_600_000;
    this.maximum = options.maxEntries ?? 1024;
    if (
      !this.directory ||
      !Number.isSafeInteger(this.ttl) ||
      this.ttl < 1 ||
      !Number.isSafeInteger(this.maximum) ||
      this.maximum < 1
    )
      throw new TypeError("Invalid conversation replay storage options");
  }
  private async get(key: string): Promise<RecordValue | undefined> {
    try {
      const path = join(this.directory, key + ".json");
      if ((await stat(path)).size > limit) throw new Error("Oversize replay record");
      const v = JSON.parse(await readFile(path, "utf8")) as RecordValue;
      if (v.version !== 1 || !Number.isFinite(v.expires) || !Array.isArray(v.history))
        throw new Error("Invalid replay record");
      if (v.expires <= Date.now()) return undefined;
      return v;
    } catch (e: any) {
      if (e.code === "ENOENT") return undefined;
      throw new ReplayError("Could not read conversation replay storage.", 503);
    }
  }
  private async put(key: string, history: any[]): Promise<void> {
    const raw = JSON.stringify({ version: 1, expires: Date.now() + this.ttl, history });
    // Large media conversations remain usable, but cannot use local ID-only replay.
    if (Buffer.byteLength(raw) > limit || history.length > 512) return;
    let temporary: string | undefined;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      temporary = join(this.directory, `${key}.${randomUUID()}.tmp`);
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(raw);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(this.directory, key + ".json"));
      temporary = undefined;
      await this.sweep();
    } catch {
      throw new ReplayError("Could not persist completed conversation replay.", 503);
    } finally {
      if (temporary) await unlink(temporary).catch(() => {});
    }
  }
  private async sweep() {
    const files = await readdir(this.directory);
    if (this.swept > Date.now() - 60_000 && files.length <= this.maximum) return;
    this.swept = Date.now();
    const entries = (
      await Promise.all(
        files
          .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
          .map(async (name) => ({
            name,
            info: await stat(join(this.directory, name)).catch(() => undefined),
          })),
      )
    ).filter((v) => v.info);
    entries.sort((a, b) => b.info!.mtimeMs - a.info!.mtimeMs);
    await Promise.all(
      entries
        .filter((v, i) => i >= this.maximum || v.info!.mtimeMs < Date.now() - this.ttl)
        .map((v) => unlink(join(this.directory, v.name)).catch(() => {})),
    );
    await Promise.all(
      files
        .filter((name) => name.endsWith(".tmp"))
        .map(async (name) => {
          const path = join(this.directory, name);
          const info = await stat(path).catch(() => undefined);
          if (info && info.mtimeMs < Date.now() - 3_600_000) await unlink(path).catch(() => {});
        }),
    );
  }
  async prepare(
    request: Request,
    state: CredentialState,
    conversation: string,
  ): Promise<{ request: Request; capture(response: Response): Promise<Response> }> {
    const path = new URL(request.url).pathname;
    let kind: Kind | undefined;
    if (path === "/v1/chat/completions") kind = "chat";
    else if (path === "/v1/responses") kind = "responses";
    else if (path === "/v1/messages") kind = "messages";
    else if (/\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/.test(path))
      kind = "gemini";
    else if (/\/(?:v1|v1beta|v1beta1)\/interactions$/.test(path)) kind = "interactions";
    const passthrough = { request, capture: async (response: Response) => response };
    if (!kind || request.method !== "POST") return passthrough;
    let body: Wire;
    try {
      body = await request.clone().json();
    } catch {
      return passthrough;
    }
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      body.n > 1 ||
      body.generationConfig?.candidateCount > 1 ||
      body.background ||
      body.agent
    )
      return passthrough;
    const field =
      kind === "chat" || kind === "messages"
        ? "messages"
        : kind === "gemini"
          ? "contents"
          : "input";
    let input: any[] = body[field];
    if (typeof input === "string")
      input =
        kind === "responses"
          ? [{ role: "user", content: input }]
          : [{ type: "user_input", content: [{ type: "text", text: input }] }];
    if (!Array.isArray(input) || input.length > 512) return passthrough;
    const c = state.credentials;
    let tokenIdentity: unknown;
    try {
      const token = c.id_token ?? c.idToken ?? c.access_token ?? c.accessToken;
      if (typeof token === "string") {
        const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
        tokenIdentity = claims["https://api.openai.com/auth"]?.chatgpt_account_id ?? claims.sub;
      }
    } catch {
      /* Opaque tokens use the saved credential identity below. */
    }
    // Stable account identity across token refresh. Hashes, not secrets, form filenames.
    const identity =
      c.accountId ??
      c.account_id ??
      c.subject ??
      tokenIdentity ??
      c.email ??
      c.clientDeviceId ??
      c.clientEmail ??
      c.apiKey ??
      c.deviceID ??
      c.refreshToken ??
      c.refresh_token ??
      c.accessToken ??
      c.access_token ??
      c;
    const scope = hash([
      state.provider,
      identity,
      c.baseURL,
      c.project,
      c.location,
      c.headers,
      body.model ?? path.split("/models/")[1]?.split(":")[0],
      conversation,
      kind,
    ]);
    // CLIProxyAPI's Antigravity OpenAI-chat ledger binds historical signatures
    // to system instructions and history, not the current turn's tool menu.
    const historicalTools = state.provider !== "antigravity" || kind !== "chat";
    const settings = canonical({
      instructions: body.instructions,
      system: body.system,
      systemInstruction: body.systemInstruction,
      tools: historicalTools ? body.tools : undefined,
      toolConfig: historicalTools ? body.toolConfig : undefined,
      thinking: body.thinking,
      reasoning: body.reasoning,
      reasoning_effort: body.reasoning_effort,
      generationConfig: body.generationConfig,
      generation_config: body.generation_config,
    });
    const digest = () => createHash("sha256").update(JSON.stringify([scope, settings]) + "\n");
    const historyKey = (history: any[]) => {
      const key = digest();
      for (const item of history) {
        const value = visible(item);
        if (value !== undefined) key.update(JSON.stringify(value) + "\n");
      }
      return key.digest("hex");
    };
    const previousKey = kind === "responses" ? "previous_response_id" : "previous_interaction_id";
    let changed = false;
    if (
      (kind === "responses" || kind === "interactions") &&
      typeof body[previousKey] === "string" &&
      body[previousKey]
    ) {
      const previous = await this.get(hash([scope, "id", body[previousKey]]));
      if (!previous)
        throw new ReplayError(
          "Previous conversation is unavailable or expired in local replay storage. Supply full history.",
        );
      input = [...previous.history, ...input];
      delete body[previousKey];
      changed = true;
    }
    // Match complete visible prefixes, including prior user/tool turns and tool schemas.
    // Never select hidden state merely because two tool names or argument lists match.
    const prefixDigest = digest();
    let restored: any[] = [];
    for (let index = 0; index < input.length; index++) {
      const turn = input[index];
      restored.push(turn);
      const value = visible(turn);
      if (value !== undefined) prefixDigest.update(JSON.stringify(value) + "\n");
      if (
        !turn ||
        !(
          ["assistant", "model"].includes(turn.role) ||
          ["function_call", "model_output", "function_result"].includes(turn.type)
        )
      )
        continue;
      // A Responses reasoning item may follow the visible message. Include
      // already supplied adjacent hidden state before restoring a cached prefix,
      // otherwise restore would insert it and the next loop would append it again.
      while (index + 1 < input.length && hidden(input[index + 1])) restored.push(input[++index]);
      const key = prefixDigest.copy().digest("hex");
      const cached = await this.get(key);
      if (cached && historyKey(cached.history) === key) {
        const next = restore(restored, cached.history);
        changed ||= JSON.stringify(next) !== JSON.stringify(restored);
        restored = next;
      }
    }
    input = restored;
    if (changed) body[field] = input;
    const prepared = changed ? new Request(request, { body: JSON.stringify(body) }) : request;
    const save = async (output: any[], id?: string) => {
      if (!output.length || request.signal.aborted) return;
      const history = [...input, ...output];
      await this.put(historyKey(history), history);
      if (id) await this.put(hash([scope, "id", id]), history);
    };
    const selected = kind;
    return {
      request: prepared,
      capture: async (response: Response) => {
        if (!response.ok || !response.body) return response;
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          const abort = new AbortController(),
            signal = AbortSignal.any([request.signal, abort.signal]);
          const accumulator = new ReplayAccumulator(selected);
          async function* events() {
            let saved = false;
            for await (const event of parseSSE(response.body!, signal)) {
              if (event.data !== "[DONE]") {
                let value: any;
                try {
                  value = JSON.parse(event.data);
                } catch {
                  yield encodeSSE(event.event, event.data);
                  continue;
                }
                for (const row of Array.isArray(value) ? value : [value]) accumulator.observe(row);
              }
              if (accumulator.complete && !saved) {
                await save(
                  wasStreamRecovered(response)
                    ? accumulator.output.map(withoutRecoveredTextSignatures)
                    : accumulator.output,
                  accumulator.id,
                );
                saved = true;
              }
              yield encodeSSE(event.event === "message" ? undefined : event.event, event.data);
            }
          }
          return streamSSE(events(), response, () => abort.abort());
        }
        const value = (await response.json()) as Wire;
        const accumulator = new ReplayAccumulator(selected);
        accumulator.result(value);
        if (accumulator.complete) await save(accumulator.output, accumulator.id);
        return Response.json(value, {
          status: response.status,
          headers: translatedHeaders(response),
        });
      },
    };
  }
}

class ReplayAccumulator {
  output: any[] = [];
  id?: string;
  complete = false;
  private bytes = 0;
  private failed = false;
  private blocks = new Map<number, Wire>();
  private args = new Map<number, string>();
  private message: Wire = { role: "assistant", content: null };
  private stopped = new Set<number>();
  private calls = new Map<number, Wire>();
  private toolIndexes = new ToolCallIndexes();
  constructor(private kind: Kind) {}
  private validMessage(message: Wire | undefined): boolean {
    if (!message || typeof message !== "object") return false;
    try {
      for (const call of message.tool_calls ?? []) {
        if (!call.id || !call.function?.name || typeof call.function.arguments !== "string")
          return false;
        JSON.parse(call.function.arguments);
      }
      if (message.function_call) {
        if (!message.function_call.name || typeof message.function_call.arguments !== "string")
          return false;
        JSON.parse(message.function_call.arguments);
      }
      return true;
    } catch {
      return false;
    }
  }
  result(v: Wire) {
    if (!v || v.error) return;
    this.id = v.id;
    if (
      this.kind === "chat" &&
      v.choices?.length === 1 &&
      this.validMessage(v.choices[0].message) &&
      ["stop", "tool_calls", "function_call"].includes(v.choices[0].finish_reason)
    ) {
      this.output = [v.choices[0].message];
      this.complete = true;
    }
    if (this.kind === "responses" && v.status === "completed" && Array.isArray(v.output)) {
      const output = v.output.filter(
        (item: Wire) => !(item?.type === "reasoning" && item.status === "incomplete"),
      );
      const calls = new Set<string>();
      try {
        for (const item of output) {
          if (!item || ["in_progress", "incomplete"].includes(item.status)) return;
          if (item.type !== "function_call") continue;
          if (
            !item.call_id ||
            calls.has(item.call_id) ||
            !item.name ||
            typeof item.arguments !== "string"
          )
            return;
          JSON.parse(item.arguments);
          calls.add(item.call_id);
        }
      } catch {
        return;
      }
      this.output = output;
      this.complete = true;
    }
    if (
      this.kind === "messages" &&
      v.stop_reason &&
      v.stop_reason !== "max_tokens" &&
      Array.isArray(v.content)
    ) {
      this.output = [{ role: "assistant", content: v.content }];
      this.complete = true;
    }
    if (this.kind === "gemini") {
      const root = v.response ?? v;
      if (root.candidates?.length === 1 && root.candidates[0].finishReason === "STOP") {
        this.output = [root.candidates[0].content ?? { role: "model", parts: [] }];
        this.complete = true;
      }
    }
    if (this.kind === "interactions" && v.status === "completed" && Array.isArray(v.steps)) {
      this.output = v.steps;
      this.complete = true;
    }
  }
  observe(v: Wire) {
    if (this.failed || !v || typeof v !== "object") return;
    this.bytes += Buffer.byteLength(JSON.stringify(v));
    if (
      this.bytes > limit ||
      v.error ||
      ["error", "response.failed", "interaction.failed"].includes(v.type ?? v.event_type)
    ) {
      this.failed = true;
      this.complete = false;
      this.output = [];
      return;
    }
    if (this.kind === "responses") {
      if (v.type === "response.output_item.done")
        this.blocks.set(v.output_index ?? this.blocks.size, v.item);
      if (["response.completed", "response.incomplete"].includes(v.type))
        this.result({
          ...v.response,
          output: v.response?.output?.length
            ? v.response.output
            : [...this.blocks].sort(([a], [b]) => a - b).map(([, b]) => b),
        });
    } else if (this.kind === "chat") {
      if (v.choices?.length > 1) {
        this.failed = true;
        return;
      }
      const choice = v.choices?.[0];
      if (!choice) return;
      const d = choice.delta ?? {};
      this.id = v.id;
      for (const key of ["content", "reasoning_content", "reasoning_signature"])
        if (typeof d[key] === "string") this.message[key] = (this.message[key] ?? "") + d[key];
      for (const block of d.reasoning_blocks ?? []) {
        const blocks = (this.message.reasoning_blocks ??= []);
        const prior = blocks.at(-1);
        if (
          block.thought === true &&
          typeof block.text === "string" &&
          prior?.thought === true &&
          typeof prior.text === "string" &&
          !prior.thoughtSignature
        )
          Object.assign(prior, block, { text: prior.text + block.text });
        else blocks.push({ ...block });
      }
      if (d.reasoning_items) (this.message.reasoning_items ??= []).push(...d.reasoning_items);
      for (const part of d.gemini_text_parts ?? []) {
        const parts = (this.message.gemini_text_parts ??= []);
        const prior = parts.at(-1);
        if (prior && !prior.thoughtSignature)
          Object.assign(prior, part, { text: prior.text + part.text });
        else parts.push({ ...part });
      }
      if (d.function_call) {
        const prior = (this.message.function_call ??= { name: "", arguments: "" });
        prior.name += d.function_call.name ?? "";
        prior.arguments += d.function_call.arguments ?? "";
      }
      for (const [position, c] of (d.tool_calls ?? []).entries()) {
        const index = this.toolIndexes.index(c, position);
        const prior = this.calls.get(index) ?? {
          id: "",
          type: "function",
          function: { name: "", arguments: "" },
        };
        if (c.id) prior.id = c.id;
        if (c.function?.name) prior.function.name += c.function.name;
        if (c.function?.arguments) prior.function.arguments += c.function.arguments;
        if (c.thought_signature) prior.thought_signature = c.thought_signature;
        this.calls.set(index, prior);
      }
      if (["stop", "tool_calls", "function_call"].includes(choice.finish_reason)) {
        if (!this.message.gemini_text_parts?.some((part: Wire) => part.thoughtSignature))
          delete this.message.gemini_text_parts;
        if (this.calls.size)
          this.message.tool_calls = [...this.calls].sort(([a], [b]) => a - b).map(([, b]) => b);
        if (!this.validMessage(this.message)) return;
        this.output = [this.message];
        this.complete = true;
      }
    } else if (this.kind === "messages") {
      if (v.type === "message_start") this.id = v.message?.id;
      if (v.type === "content_block_start") this.blocks.set(v.index, { ...v.content_block });
      if (v.type === "content_block_stop") this.stopped.add(v.index);
      if (v.type === "content_block_delta") {
        const b = this.blocks.get(v.index),
          d = v.delta;
        if (!b || !d) {
          this.failed = true;
          return;
        }
        const key = (
          { text_delta: "text", thinking_delta: "thinking", signature_delta: "signature" } as Wire
        )[d.type];
        if (key) b[key] = (b[key] ?? "") + (d[key] ?? "");
        else if (d.type === "citations_delta") (b.citations ??= []).push(d.citation);
        else if (d.type !== "input_json_delta") {
          this.failed = true;
          return;
        }
        if (d.type === "input_json_delta")
          this.args.set(v.index, (this.args.get(v.index) ?? "") + d.partial_json);
      }
      if (v.type === "message_delta") this.message.stop_reason = v.delta?.stop_reason;
      if (v.type === "message_stop" && this.message.stop_reason) {
        if ([...this.blocks.keys()].some((index) => !this.stopped.has(index))) return;
        try {
          for (const [index, args] of this.args) this.blocks.get(index)!.input = JSON.parse(args);
        } catch {
          this.failed = true;
          return;
        }
        this.result({
          id: this.id,
          stop_reason: this.message.stop_reason,
          content: [...this.blocks].sort(([a], [b]) => a - b).map(([, b]) => b),
        });
      }
    } else if (this.kind === "gemini") {
      const root = v.response ?? v;
      if (root.candidates?.length > 1) {
        this.failed = true;
        return;
      }
      const c = root.candidates?.[0];
      if (!c) return;
      if (c.index !== undefined && c.index !== 0) {
        this.failed = true;
        this.complete = false;
        this.output = [];
        return;
      }
      const last = this.output[0] ?? { role: "model", parts: [] };
      for (const p of c.content?.parts ?? []) {
        const prior = last.parts.at(-1);
        if (
          typeof p.text === "string" &&
          typeof prior?.text === "string" &&
          !!prior.thought === !!p.thought &&
          !prior.thoughtSignature
        )
          Object.assign(prior, p, { text: prior.text + p.text });
        else last.parts.push({ ...p });
      }
      this.output = [last];
      if (c.finishReason === "STOP") this.complete = true;
    } else {
      const type = v.event_type ?? v.type;
      if (type === "step.start") this.blocks.set(v.index, { ...v.step });
      if (type === "step.stop") this.stopped.add(v.index);
      if (type === "step.delta") {
        const b = this.blocks.get(v.index),
          d = v.delta;
        if (!b || !d) return;
        if (d.type === "text") (b.content ??= [{ type: "text", text: "" }])[0].text += d.text ?? "";
        if (d.type === "thought_summary")
          (b.content ??= [{ type: "text", text: "" }])[0].text += d.content?.text ?? "";
        if (d.type === "thought_signature") b.signature = (b.signature ?? "") + d.signature;
        if (d.type === "arguments_delta")
          this.args.set(v.index, (this.args.get(v.index) ?? "") + d.arguments);
        if (d.type === "function_result") Object.assign(b, d);
        if (
          ![
            "text",
            "thought_summary",
            "thought_signature",
            "arguments_delta",
            "function_result",
          ].includes(d.type)
        ) {
          this.failed = true;
          return;
        }
      }
      if (type === "interaction.completed") {
        if (
          !v.interaction?.steps &&
          [...this.blocks.keys()].some((index) => !this.stopped.has(index))
        )
          return;
        try {
          for (const [index, args] of this.args)
            this.blocks.get(index)!.arguments = JSON.parse(args);
        } catch {
          this.failed = true;
          return;
        }
        this.result({
          ...v.interaction,
          steps:
            v.interaction?.steps ?? [...this.blocks].sort(([a], [b]) => a - b).map(([, b]) => b),
        });
      }
    }
  }
}
