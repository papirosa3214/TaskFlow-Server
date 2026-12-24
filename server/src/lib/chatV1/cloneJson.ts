/** Copy an already validated JSON payload without recursive stack limits. */
export function cloneJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const allocate = (source: object): object => Array.isArray(source)
    ? new Array(source.length)
    : Object.create(Object.getPrototypeOf(source) === null ? null : Object.prototype);
  const root = allocate(value);
  const copies = new WeakMap<object, object>([[value, root]]);
  const pending: Array<{ source: object; target: object }> = [{ source: value, target: root }];
  while (pending.length > 0) {
    const { source, target } = pending.pop()!;
    for (const key of Object.keys(source)) {
      const child: unknown = (source as Record<string, unknown>)[key];
      let copy = child;
      if (child !== null && typeof child === "object") {
        let container = copies.get(child);
        if (!container) {
          container = allocate(child);
          copies.set(child, container);
          pending.push({ source: child, target: container });
        }
        copy = container;
      }
      // Treat __proto__ as data, just as JSON.parse does.
      Object.defineProperty(target, key, { value: copy, enumerable: true, writable: true, configurable: true });
    }
  }
  return root as T;
}
