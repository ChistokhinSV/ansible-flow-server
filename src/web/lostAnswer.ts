// AFS-575: a switch whose answer was lost is neither on nor off for sure: it is read again until the
// server says, never set back by guess.
import { useCallback, useEffect, useRef } from 'react';
import { answerLost } from './api';

const AGAIN_MS = 3_000;

/** `read` until it answers; undefined when the server refuses it, or the part is left first. */
export function useReadAgain(): <T>(read: () => Promise<T>) => Promise<T | undefined> {
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  return useCallback(async (read) => {
    while (!gone.current)
      try {
        const now = await read();
        return gone.current ? undefined : now;
      } catch (e) {
        if (!answerLost(e)) return undefined;
        await new Promise((next) => setTimeout(next, AGAIN_MS));
      }
    return undefined;
  }, []);
}
