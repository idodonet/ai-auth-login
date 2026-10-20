import type { JSONBody } from "./openai.js";

/** Some compatible providers omit indexes; keep parallel calls distinct by ID. */
export class ToolCallIndexes {
  private ids = new Map<string, number>();
  private positions = new Map<number, number>();
  private next = 0;

  index(call: JSONBody, position: number): number {
    let index =
      Number.isSafeInteger(call.index) && call.index >= 0
        ? call.index
        : call.id
          ? this.ids.get(call.id)
          : this.positions.get(position);
    index ??= this.next++;
    this.next = Math.max(this.next, index + 1);
    if (call.id) this.ids.set(call.id, index);
    this.positions.set(position, index);
    return index;
  }
}
