import { report } from "../../../platform/errors/report";
import type { Session } from "../model/session";
import {
  ARMED_RESUMES_KEY,
  nextArmedResumes,
  readArmedResumes,
  type ArmedResumes,
} from "../model/usageLimitResume";

// A read-modify-write of the shared list must be atomic across windows.
function withLock<T>(run: () => T) {
  return navigator.locks ? navigator.locks.request(ARMED_RESUMES_KEY, run).catch(run) : run();
}

/** Each window remembers its own changes. Only merge those into shared
 * storage, so a stale window cannot put back a reset another one took. */
export function createArmedResumeStore() {
  let available = true;
  function read(): ArmedResumes {
    if (!available) return {};
    try {
      return readArmedResumes(localStorage.getItem(ARMED_RESUMES_KEY));
    } catch (error) {
      available = false;
      report(error, "usageLimitResume.load");
      return {};
    }
  }

  let local = read();
  function write(shared: ArmedResumes) {
    try {
      localStorage.setItem(ARMED_RESUMES_KEY, JSON.stringify(shared));
    } catch (error) {
      available = false;
      report(error, "usageLimitResume.save");
    }
  }

  function save(next: ArmedResumes) {
    if (next === local) return;
    const previous = local;
    local = next;
    if (!available) return;
    void withLock(() => {
      const shared = Object.assign(Object.create(null) as Record<string, number>, read());
      let changed = false;
      for (const id of Object.keys(previous)) {
        if (next[id] == null && shared[id] === previous[id]) {
          delete shared[id];
          changed = true;
        }
      }
      for (const [id, at] of Object.entries(next)) {
        if (previous[id] !== at && shared[id] !== at) {
          shared[id] = at;
          changed = true;
        }
      }
      if (available && changed) write(shared);
    });
  }

  function forget(id: string) {
    if (local[id] == null) return;
    const next = { ...local };
    delete next[id];
    save(next);
  }

  return {
    forget,
    refresh(sessions: readonly Session[], loading: ReadonlySet<string>) {
      const shared = { ...read() };
      // A late read of the same armed chat is not a new scheduling decision.
      // Keep its baseline so sync cannot recreate a reset just taken elsewhere.
      for (const id of loading) shared[id] = local[id];
      local = nextArmedResumes(shared, sessions);
    },
    sync(sessions: readonly Session[]) {
      save(nextArmedResumes(local, sessions));
      return local;
    },
    // Consume the entry before submission, even if the continue is refused.
    // With no storage, a loaded chat can still use its in-memory timer.
    take(id: string, at: number, stillArmed: () => boolean) {
      return withLock(() => {
        if (local[id] !== at || !stillArmed()) return false;
        const shared = { ...read() };
        if (available && shared[id] !== at) return false;
        delete shared[id];
        // A failed write still lets this window continue its own chat. Refusing
        // would leave it waiting with nothing to wake it.
        if (available) write(shared);
        return true;
      });
    },
  };
}
