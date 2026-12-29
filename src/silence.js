// Watch one turn. A heartbeat from twinwork itself is never evidence that
// the AI is making progress. Questions suspend the clock until answered.
export function watchSilence({ name, stop, ask, interactive, quietMs, idleMs, lastSeen }) {
  const limit = interactive ? quietMs : idleMs;
  const minutes = limit / 60_000;
  const title = `No sign of life for ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const questions = new AbortController();
  let pending = 0;
  let warning;
  let timer;
  let last = Date.now();

  function activity() {
    last = Date.now();
    warning?.abort();
    warning = null;
    if (!pending && !questions.signal.aborted && !timer) schedule(limit);
  }

  function schedule(ms) {
    timer = setTimeout(check, Math.min(ms, 2_147_483_647));
  }

  async function check() {
    timer = null;
    if (pending || questions.signal.aborted) return;
    last = Math.max(last, Math.min(Date.now(), lastSeen()));
    const left = limit - (Date.now() - last);
    if (left > 0) return schedule(left);
    if (interactive) {
      const request = warning = new AbortController();
      let keep = false;
      try {
        keep = await ask({ from: name, kind: 'silence', title }, request.signal);
      } catch {
        // The person can no longer be reached.
      }
      if (request.signal.aborted) return;
      warning = null;
      if (keep) return activity();
    }
    stop.abort(new Error(title));
  }

  function close() {
    clearTimeout(timer);
    warning?.abort();
    questions.abort();
    stop.signal.removeEventListener('abort', close);
  }
  stop.signal.addEventListener('abort', close, { once: true });
  activity();
  async function pause(work) {
    if (questions.signal.aborted) return false;
    pending++;
    activity();
    try {
      return await work();
    } finally {
      pending--;
      activity();
    }
  }
  return {
    activity, close, pause,
    ask: (q) => pause(() => ask({ ...q, from: name }, questions.signal)),
  };
}
