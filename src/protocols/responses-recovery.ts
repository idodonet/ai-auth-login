import type { JSONBody } from "./openai.js";
import { reasoningPrefix, seal, unseal } from "./capsules.js";

/** Recovery joins generations whose visible text signatures have different contexts. */
export function withoutRecoveredTextSignatures(item: JSONBody): JSONBody {
  const result = { ...item };
  delete result.gemini_text_parts;
  if (
    result.type === "reasoning" &&
    typeof result.encrypted_content === "string" &&
    result.encrypted_content.startsWith(reasoningPrefix)
  ) {
    try {
      const carrier = unseal(reasoningPrefix, result.encrypted_content);
      if ("gemini_text_parts" in carrier) {
        delete carrier.gemini_text_parts;
        result.encrypted_content = seal(reasoningPrefix, carrier);
      }
    } catch {
      // Malformed private state cannot be replayed, but must not turn a
      // successfully recovered visible answer into a storage error.
      delete result.encrypted_content;
    }
  }
  return result;
}

/** Keep a single Responses event timeline while appending continuation messages. */
export class ResponsesRecovery {
  answer = "";
  unsafe = false;
  terminal = false;
  private metadata: JSONBody | undefined;
  private items: JSONBody[] = [];
  private offset = 0;
  private sequence = 0;
  private ids = new Map<string, string>();
  private finished = new Set<number>();
  private recovering = false;

  accept(value: JSONBody, retry: boolean): JSONBody | undefined {
    const type = value.type;
    if (value.response) {
      const metadata = (this.metadata ??= value.response as JSONBody);
      // A recovered final ID must still refer to a real stored upstream response.
      if (!["response.completed", "response.incomplete"].includes(type))
        value.response = { ...value.response, id: metadata.id, created_at: metadata.created_at };
    }
    if (retry && ["response.created", "response.in_progress"].includes(type)) return;
    if (typeof value.output_index === "number") value.output_index += this.offset;
    if (value.item) {
      const item = (value.item = this.recovering
        ? withoutRecoveredTextSignatures(value.item)
        : value.item);
      if (type === "response.output_item.added") {
        const id = this.items.some((prior) => prior.id === item.id)
          ? `${item.id}_recovery_${this.offset}`
          : item.id;
        this.ids.set(item.id, id);
      }
      item.id = this.ids.get(item.id) ?? item.id;
      if (!["message", "reasoning"].includes(item.type)) this.unsafe = true;
      this.items[value.output_index] = structuredClone(item);
      if (type === "response.output_item.done") this.finished.add(value.output_index);
    }
    if (value.item_id) value.item_id = this.ids.get(value.item_id) ?? value.item_id;
    const item = this.items[value.output_index];
    if (item && type === "response.content_part.added") {
      (item.content ??= [])[value.content_index] = structuredClone(value.part);
    }
    if (type === "response.output_text.delta") {
      this.answer += value.delta;
      if (item) {
        const part = ((item.content ??= [])[value.content_index] ??= {
          type: "output_text",
          text: "",
          annotations: [],
        });
        part.text += value.delta;
      }
    }
    if (item && type === "response.reasoning_summary_text.delta") {
      const part = ((item.summary ??= [])[value.summary_index] ??= {
        type: "summary_text",
        text: "",
      });
      part.text += value.delta;
    }
    if (type.includes("refusal") || type.includes("audio") || type.includes("function_call"))
      this.unsafe = true;
    if (["response.completed", "response.incomplete"].includes(type)) {
      this.terminal = true;
      for (const [index, output] of (value.response.output ?? []).entries()) {
        this.items[this.offset + index] = {
          ...(this.recovering ? withoutRecoveredTextSignatures(output) : output),
          id: this.ids.get(output.id) ?? output.id,
        };
      }
      value.response.output = structuredClone(this.items);
    }
    return { ...value, sequence_number: this.sequence++ };
  }

  *continue(): Generator<JSONBody> {
    this.recovering = true;
    this.items = this.items.map(withoutRecoveredTextSignatures);
    for (let index = this.offset; index < this.items.length; index++) {
      const item = this.items[index];
      if (!item || this.finished.has(index)) continue;
      // Only the provider can complete signed reasoning. A text continuation
      // must never promote an interrupted reasoning item into replayable state.
      item.status = item.type === "reasoning" ? "incomplete" : "completed";
      if (item.type === "reasoning") delete item.encrypted_content;
      for (const [content_index, part] of (item.content ?? []).entries()) {
        if (part.type === "output_text")
          yield {
            type: "response.output_text.done",
            item_id: item.id,
            output_index: index,
            content_index,
            text: part.text,
            sequence_number: this.sequence++,
          };
        yield {
          type: "response.content_part.done",
          item_id: item.id,
          output_index: index,
          content_index,
          part: structuredClone(part),
          sequence_number: this.sequence++,
        };
      }
      yield {
        type: "response.output_item.done",
        output_index: index,
        item: structuredClone(item),
        sequence_number: this.sequence++,
      };
    }
    this.offset = this.items.length;
    this.ids.clear();
  }
}
