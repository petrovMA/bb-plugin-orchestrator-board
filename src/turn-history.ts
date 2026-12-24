import type { BbPort, Thread } from "./bb-port.ts";

type Search = { at: number; statusAt: number; before?: number; result?: boolean };

export class TurnHistory {
  private readonly searches = new Map<string, Search>();
  invalidate(id: string) { this.searches.delete(id); }
  async shouldPause(bb: BbPort, thread: Thread, at: number) {
    let search = this.searches.get(thread.id);
    if (!search || search.at !== at || search.statusAt !== thread.statusChangedAt) {
      search = { at, statusAt: thread.statusChangedAt };
      this.searches.set(thread.id, search);
    }
    if (search.result !== undefined) return search.result;
    for (let page = 0; page < 2; page++) {
      const events = await bb.completions(thread.id, search.before);
      if (!events) return undefined;
      let before = search.before ?? Infinity;
      for (const event of events) {
        if (event.type !== "turn/completed" || !Number.isSafeInteger(event.seq) || event.seq < 0 ||
          event.seq >= before || !Number.isFinite(event.createdAt)) {
          search.before = undefined;
          return undefined;
        }
        before = event.seq;
        if (event.createdAt < at) return search.result = true;
        if (event.data.status === "completed" && !("error" in event.data && event.data.error)) return search.result = false;
      }
      if (events.length < 50) return search.result = true;
      search.before = before;
    }
    return undefined;
  }
}
