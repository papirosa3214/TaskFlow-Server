/** JSON containers only: class instances cannot survive the wire unchanged. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Validate nested payloads without recursive calls; reject cycles, allow shared leaves. */
export function isJsonValue(value: unknown): boolean {
  const active = new WeakSet<object>();
  const complete = new WeakSet<object>();
  const pending: Array<{ value: unknown; exit: boolean }> = [{ value, exit: false }];
  while (pending.length > 0) {
    const frame = pending.pop()!;
    const item = frame.value;
    if (item === null || typeof item === "string" || typeof item === "boolean") continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return false;
      continue;
    }
    if (typeof item !== "object") return false;
    if (frame.exit) {
      active.delete(item);
      complete.add(item);
      continue;
    }
    if (active.has(item)) return false;
    if (complete.has(item)) continue;
    if (!Array.isArray(item) && !isPlainObject(item)) return false;
    active.add(item);
    pending.push({ value: item, exit: true });
    if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) pending.push({ value: item[i], exit: false });
    } else {
      for (const key of Object.keys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        // JSON.parse never makes accessors; validating a payload must not invoke them.
        if (!descriptor || !("value" in descriptor)) return false;
        pending.push({ value: descriptor.value, exit: false });
      }
    }
  }
  return true;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && isJsonValue(value);
}
