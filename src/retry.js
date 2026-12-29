import { setTimeout as wait } from 'node:timers/promises';
import { status } from './format.js';

function failure(error) {
  const text = [error.status, error.code, error.message].join(' ');
  if (/\b429\b|usage[ _-]?limit|rate[ _-]?limit|out of credits|quota|hit your limit|reached your .*limit/i.test(text)) return 'usage_limit';
  if (/\b401\b|signed out|not (logged|signed) in|unauthenticated|authentication required|sign in first|please (log|sign) in|session (has )?expired|(?:expired|invalid) (?:access |refresh )?token/i.test(text)) return 'signed_out';
  if (/\b(?:408|500|502|503|504|529|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|EPIPE)\b|temporar(?:y|ily)|service unavailable|overloaded|network error|fetch failed|timed? out|connection (?:was )?(?:reset|lost|closed)|stream disconnected/i.test(text)) return 'temporary';
  return 'permanent';
}

async function reconnect(ai, ask, signIn, signal) {
  const automatic = !!ai.account?.signIn;
  const detail = automatic
    ? 'Finish signing in on the page that opens. This AI can then continue.'
    : `Open ${ai.label} and sign in there. Then try again.`;
  const approved = await ask({ kind: automatic ? 'signin' : 'manual', title: 'needs you to sign in', detail });
  if (!approved || signal.aborted) return false;
  if (!automatic) return true;
  const job = signIn(ai);
  const cancel = () => job.stop();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await job.done;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// Keep the worker (and its conversation) for all attempts of this turn.
// Never feed an old task offer back to an AI after the board has changed.
export async function attemptTurn(m, prompt, { store, goal, retryMs, signIn, interactive }, attempt) {
  const { ai, watch, stop: { signal } } = m;
  let retries = 0;
  let asked = false;
  for (;;) {
    signal.throwIfAborted();
    try {
      const result = await attempt(prompt);
      m.failure = null;
      return result;
    } catch (error) {
      signal.throwIfAborted();
      m.failure = failure(error);
      if (ai.kind === 'api') throw error; // chat already retries individual requests
      if (m.failure === 'temporary' && retries < retryMs.length) {
        const ms = retryMs[retries++];
        store.send('twinwork', `${ai.name} had a temporary problem. Trying again in ${ms / 1000} seconds.`, { quiet: true });
        await wait(ms, undefined, { signal });
      } else if (m.failure === 'signed_out' && interactive && !asked) {
        asked = true;
        const ok = await watch.pause(() => reconnect(ai, watch.ask, signIn, signal));
        if (!ok) throw error;
      } else {
        throw error;
      }
      signal.throwIfAborted();
      watch.activity();
      prompt = `Your last turn was interrupted. Check the files and the board first. Keep finished work, do not repeat commands or tasks already completed, and continue only what is still needed. If everything is done, report the result.

Goal: ${goal}

${status(store, ai.name)}`;
    }
  }
}
