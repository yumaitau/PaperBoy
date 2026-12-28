const DEFAULT_MAX_JSON_DEPTH = 64;

/**
 * Compute a strict lower bound on the UTF-8 byte length of `JSON.stringify(value)`
 * without allocating serialized strings, aborting immediately once the remaining
 * byte budget goes negative, nesting exceeds `maxDepth`, or a cycle is seen.
 *
 * Every UTF-16 code unit encodes to at least one UTF-8 byte in JSON, so string
 * lengths are safe lower bounds and valid values within `maxBytes` are never
 * rejected early.
 */
function lowerBoundExceedsBudget(
  value: unknown,
  budget: { remaining: number },
  maxDepth: number,
  depth: number,
  seen: Set<object>,
): boolean {
  if (budget.remaining < 0 || depth > maxDepth) {
    return true;
  }

  if (value === null || typeof value === "boolean") {
    budget.remaining -= 4;
    return budget.remaining < 0;
  }

  if (typeof value === "number") {
    budget.remaining -= 1;
    return budget.remaining < 0;
  }

  if (typeof value === "string") {
    budget.remaining -= value.length + 2;
    return budget.remaining < 0;
  }

  if (typeof value === "bigint") {
    return true;
  }

  if (typeof value !== "object") {
    return false;
  }

  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    budget.remaining -= 2;
    return budget.remaining < 0;
  }

  if (seen.has(value)) {
    return true;
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      budget.remaining -= 2 + Math.max(0, value.length - 1);
      if (budget.remaining < 0) return true;
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        if (
          item === undefined ||
          typeof item === "function" ||
          typeof item === "symbol"
        ) {
          budget.remaining -= 4;
          if (budget.remaining < 0) return true;
          continue;
        }
        if (lowerBoundExceedsBudget(item, budget, maxDepth, depth + 1, seen)) {
          return true;
        }
      }
      return false;
    }

    budget.remaining -= 2;
    if (budget.remaining < 0) return true;
    const keys = Object.keys(value);
    let emitted = 0;
    const record = value as Record<string, unknown>;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const entry = record[key];
      if (
        entry === undefined ||
        typeof entry === "function" ||
        typeof entry === "symbol"
      ) {
        continue;
      }
      budget.remaining -= key.length + 3 + (emitted > 0 ? 1 : 0);
      emitted += 1;
      if (budget.remaining < 0) return true;
      if (lowerBoundExceedsBudget(entry, budget, maxDepth, depth + 1, seen)) {
        return true;
      }
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

export function withinJsonByteLimit(
  value: unknown,
  maxBytes: number,
  maxDepth = DEFAULT_MAX_JSON_DEPTH,
): boolean {
  if (
    lowerBoundExceedsBudget(
      value,
      { remaining: maxBytes },
      maxDepth,
      0,
      new Set<object>(),
    )
  ) {
    return false;
  }

  try {
    const serialized = JSON.stringify(value);
    return (
      typeof serialized === "string" &&
      Buffer.byteLength(serialized, "utf8") <= maxBytes
    );
  } catch {
    return false;
  }
}
