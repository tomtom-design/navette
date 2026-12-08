export type Listener<E> = (event: E) => void;

/** Minimal synchronous emitter; a throwing listener never affects the others. */
export class Emitter<E> {
  private readonly listeners = new Set<Listener<E>>();

  on(listener: Listener<E>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: E): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // ignore faulty listeners (e.g. a destroyed window)
      }
    }
  }
}
