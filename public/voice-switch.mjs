// Chooses which voice computer speaks. All of them have the same voice. Used by the server (admin link) and by the call page (HighLevel).
// Computers are used in the given order: the first is the main one. A computer that is busy, off or slow is passed over in the same sentence.
// It knows computers only by their address. No caller, account or permission ever reaches this file.
const REST_MS = 30000;   // after a failure, a computer is asked last for this long
const FRESH_MS = 120000; // a measured speed older than this no longer counts, so the main computer gets its place back
const FASTER = 0.7;      // a backup leads only when it needs less than this share of the main computer's time

/** ids: addresses, main one first. */
export function createVoiceSwitch(ids, { now = Date.now } = {}) {
  const state = new Map(ids.map(id => [id, { restUntil: 0, pace: 0, at: 0 }]));
  const resting = id => state.get(id).restUntil > now();
  // Milliseconds of work for one millisecond of sound. 0: not known.
  const pace = id => (now() - state.get(id).at < FRESH_MS ? state.get(id).pace : 0);
  const learn = (id, took, playMs) => { if (playMs > 0) Object.assign(state.get(id), { pace: took / playMs, at: now() }); };
  const rest = id => { state.get(id).restUntil = now() + REST_MS; };

  function order() {
    const up = ids.filter(id => !resting(id));
    let lead = up[0];
    for (const id of up) if (pace(id) && pace(lead) && pace(id) < pace(lead) * (lead === up[0] ? FASTER : 1)) lead = id;
    return [...(lead === undefined ? [] : [lead]), ...up.filter(id => id !== lead), ...ids.filter(resting)];
  }

  /** The first sound that any computer returns. make(id, signal) resolves to { playMs, ... } or throws; error.busy means "ask later", not "broken".
   *  hedgeMs: how long one computer may work before the next one is asked too. */
  function first(make, { signal, hedgeMs }) {
    return new Promise((resolve, reject) => {
      const queue = order(), running = new Set();
      let timer, failure, over = false;
      const finish = (done, value) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        for (const job of running) job.stop.abort();
        done(value);
      };
      const aborted = () => {
        // A timeout is the computer's fault. A caller who spoke or left is not.
        if (signal.reason?.name === 'TimeoutError') for (const job of running) rest(job.id);
        finish(reject, signal.reason);
      };
      const next = () => {
        clearTimeout(timer);
        if (over) return;
        if (!queue.length) { if (!running.size) finish(reject, failure); return; }
        const job = { id: queue.shift(), stop: new AbortController(), started: now() };
        running.add(job);
        if (queue.length) timer = setTimeout(next, hedgeMs);
        (async () => make(job.id, AbortSignal.any([signal, job.stop.signal])))().then(result => {
          running.delete(job);
          if (over) return;
          const took = now() - job.started;
          learn(job.id, took, result.playMs);
          state.get(job.id).restUntil = 0;
          // One that worked longer and has nothing yet is at least this slow. One that only just started says nothing about its speed.
          for (const late of running) if (now() - late.started > took) learn(late.id, now() - late.started, result.playMs);
          finish(resolve, result);
        }, error => {
          running.delete(job);
          if (over) return;
          failure = error;
          if (!error?.busy) rest(job.id);
          next();
        });
      };
      if (signal.aborted) { finish(reject, signal.reason); return; }
      signal.addEventListener('abort', aborted, { once: true });
      next();
    });
  }
  return { first, order };
}
