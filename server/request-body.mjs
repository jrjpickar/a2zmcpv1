// Bound the time spent receiving a request before the Fetch handler runs.
export function readBoundedBody(req, limit, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAbort);
      req.off('error', onError);
    };
    const fail = (message, status) => {
      cleanup();
      req.pause();
      req.once('error', () => {});
      reject(Object.assign(new Error(message), { status }));
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > limit) return fail('Request body exceeds the size limit.', 413);
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    // IncomingMessage may emit an error after its aborted event.
    const onAbort = () => fail('Request aborted.', 400);
    const onError = () => fail('Request body failed.', 400);
    const timer = setTimeout(() => fail('Request body timeout.', 408), timeoutMs);
    timer.unref?.();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', onAbort);
    req.once('error', onError);
  });
}
