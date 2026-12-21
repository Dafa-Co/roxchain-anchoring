import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

interface Holder {
  owner: string;
  host: string;
  pid: number;
  renewedAt: number;
}

/**
 * One relayer per contract and API key. Two relayers on one RoxCustody API key
 * cancel each other's tokens, and custody then deletes the key.
 *
 * A file on a volume both would share: the holder renews it every `renewMs`.
 * Another process may take it only once it is `ttlMs` old, or at once if its
 * holder is a dead process on the same host (a restarted container keeps its
 * hostname).
 */
export class Lease {
  private readonly path: string;
  private readonly me: Holder;
  private readonly ttlMs: number;
  private timer: NodeJS.Timeout | undefined;

  private constructor(path: string, ttlMs: number) {
    this.path = path;
    this.ttlMs = ttlMs;
    this.me = {
      owner: randomUUID(),
      host: hostname(),
      pid: process.pid,
      renewedAt: 0,
    };
  }

  /**
   * Take the lease, or throw if another relayer holds it. `onLost` is called if
   * it is taken away later: the process must stop.
   */
  static async acquire(
    path: string,
    onLost: (e: Error) => void,
    opts: { ttlMs?: number; renewMs?: number; settleMs?: number } = {},
  ): Promise<Lease> {

    const lease = new Lease(path, opts.ttlMs ?? 120_000);
    const held = await lease.read();

    if (held && !lease.free(held)) {
      const age = Math.round((Date.now() - held.renewedAt) / 1000);
      throw new Error(
        `another relayer holds ${path} (${held.host}, pid ${held.pid}, renewed ${age} s ago)`,
      );
    }
    
    await lease.write();
    // Two starting at once: the last write wins, and the other one sees it here.
    await sleep(opts.settleMs ?? 2_000);
    if ((await lease.read())?.owner !== lease.me.owner)
      throw new Error(`another relayer took ${path} at the same moment`);
    lease.timer = setInterval(() => {
      lease.renew().catch(onLost);
    }, opts.renewMs ?? 20_000);
    lease.timer.unref();
    return lease;
  }

  async release(): Promise<void> {
    clearInterval(this.timer);
    if ((await this.read())?.owner === this.me.owner)
      await rm(this.path, { force: true });
  }

  private async renew(): Promise<void> {
    const held = await this.read();
    if (held?.owner !== this.me.owner)
      throw new Error(
        `${this.path} is now held by ${held ? `${held.host}, pid ${held.pid}` : "nobody"}`,
      );
    await this.write();
  }

  private free(held: Holder): boolean {
    if (Date.now() - held.renewedAt > this.ttlMs) return true;
    if (held.host !== this.me.host) return false;
    if (held.pid === this.me.pid) return true;
    try {
      process.kill(held.pid, 0);
      return false;
    } catch {
      return true;
    }
  }

  private async read(): Promise<Holder | null> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Holder;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(`cannot read ${this.path}: ${(e as Error).message}`);
    }
  }

  private async write(): Promise<void> {
    const tmp = `${this.path}.${this.me.owner}.tmp`;
    await writeFile(tmp, JSON.stringify({ ...this.me, renewedAt: Date.now() }));
    await rename(tmp, this.path);
  }
}
