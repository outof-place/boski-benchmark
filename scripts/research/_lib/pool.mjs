/**
 * Request scheduler: a global concurrency cap, at most `perHost` requests in
 * flight per host key, and at least `gapMs` between one request to a host
 * finishing and the next one starting. Callers pass the key so all hosts of
 * one registrable domain (apex, www) can share a single politeness budget.
 */
export function createPool({ concurrency = 8, perHost = 1, gapMs = 1000 } = {}) {
  /** @type {Map<string, { active: number, lastDone: number }>} */
  const hosts = new Map();
  const queue = [];
  let active = 0;
  let started = 0;
  let timer = null;

  function pump() {
    if (timer) clearTimeout(timer);
    timer = null;
    const now = Date.now();
    let wakeAt = Infinity;
    for (let i = 0; i < queue.length && active < concurrency;) {
      const job = queue[i];
      const host = hosts.get(job.key) ?? { active: 0, lastDone: 0 };
      const readyAt = host.lastDone + gapMs;
      if (host.active >= perHost) {
        i++;
      } else if (readyAt > now) {
        wakeAt = Math.min(wakeAt, readyAt);
        i++;
      } else {
        queue.splice(i, 1);
        hosts.set(job.key, host);
        run(job, host);
      }
    }
    if (wakeAt < Infinity) timer = setTimeout(pump, wakeAt - now);
  }

  function run(job, host) {
    active++;
    started++;
    host.active++;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        active--;
        host.active--;
        host.lastDone = Date.now();
        pump();
      });
  }

  return {
    /**
     * @template T
     * @param {string} key
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    run(key, fn) {
      return new Promise((resolve, reject) => {
        queue.push({ key, fn, resolve, reject });
        pump();
      });
    },
    stats: () => ({ active, queued: queue.length, started, hosts: hosts.size }),
  };
}

/**
 * Run `worker` over `items` with at most `limit` in flight, in order.
 * `shouldStop()` is checked before each new item starts.
 */
export async function mapLimit(items, limit, worker, shouldStop = () => false) {
  const results = Array.from({ length: items.length });
  let next = 0;
  async function lane() {
    while (next < items.length && !shouldStop()) {
      const index = next++;
      // A lane is sequential on purpose; parallelism comes from `limit` lanes.
      // oxlint-disable-next-line no-await-in-loop
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}
