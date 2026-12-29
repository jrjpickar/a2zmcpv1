// Once-only guards for a call. A key is turn id + kind + index, so a worker switch, a replayed answer
// or a dropped line cannot handle the same transcript, answer, audio piece, task or approval twice.
// The set is bounded: the oldest keys go first.
export function createOnce(limit = 500) {
  const seen = new Set();
  return {
    // true the first time, false after. Callers count a false as a dropped duplicate.
    once(turnId, kind, index = '') {
      const key = [turnId, kind, index].join(':');
      if (seen.has(key)) return false;
      seen.add(key);
      if (seen.size > limit) seen.delete(seen.values().next().value);
      return true;
    },
  };
}
