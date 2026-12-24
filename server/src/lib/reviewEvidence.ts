/** Server-owned identity of the subject, not a hash of the review packet. */
export type EvidenceIdentity = {
  surface: "chat" | "card" | "goal";
  subject: string;
  revision: number | string;
  result?: string;
  criteria?: string;
};

export function reviewEvidenceKey(id: EvidenceIdentity): string {
  return JSON.stringify([id.surface, id.subject, id.revision, id.result ?? null, id.criteria ?? null]);
}

export type ReviewEvidence<T> = Readonly<{ key: string; items: readonly T[] }>;

function stableJSON(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJSON).join(",") + "]";
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object).sort().map(key => JSON.stringify(key) + ":" + stableJSON(object[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

/** Preserve facts only across the same verified identity. Never change historical packets. */
export function appendReviewEvidence<T>(previous: ReviewEvidence<T> | undefined, key: string, additions: readonly T[]): ReviewEvidence<T> {
  const unique = new Map<string,T>();
  const old = previous?.key === key ? previous.items : [];
  for (const item of [...old,...additions]) {
    const fingerprint = stableJSON(item);
    if (!unique.has(fingerprint)) unique.set(fingerprint,item);
  }
  return {key,items:[...unique.values()]};
}
