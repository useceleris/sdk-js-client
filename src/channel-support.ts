// Variadic so message listeners can take (payload, metadata) while the
// other event listeners take a single value.
export class ListenerSet<T extends readonly unknown[]> {
  private readonly entries: { callback: (...values: T) => void }[] = [];

  constructor(private readonly containFailure: () => void) {}

  add(callback: (...values: T) => void): () => void {
    const entry = { callback };
    this.entries.push(entry);

    return () => {
      const index = this.entries.indexOf(entry);
      if (index >= 0) this.entries.splice(index, 1);
    };
  } // end method add

  dispatch(...values: T): void {
    for (const entry of this.entries.slice()) {
      if (!this.entries.includes(entry)) continue;

      try {
        entry.callback(...values);
      } catch {
        this.containFailure();
      }
    }
  } // end method dispatch
} // end class ListenerSet

export class DedupWindow {
  private readonly identifiers = new Set<string>();

  constructor(private readonly windowSize: number) {}

  // Returns false for an identifier already in the window. A new one is
  // recorded, evicting the oldest once the window is full.
  recordIfNew(identifier: string): boolean {
    if (this.identifiers.has(identifier)) return false;

    this.identifiers.add(identifier);
    if (this.identifiers.size > this.windowSize) {
      const oldest = this.identifiers.values().next().value;
      if (oldest !== undefined) this.identifiers.delete(oldest);
    }

    return true;
  } // end method recordIfNew

  clear(): void {
    this.identifiers.clear();
  } // end method clear
} // end class DedupWindow
