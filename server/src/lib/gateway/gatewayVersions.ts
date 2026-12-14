/*
 * IS-04 versions for the mirrors: "<seconds>:<nanoseconds>", a new one only
 * when a resource really changed, so the registry and every controller
 * watching it see a change exactly when there is one. Strictly increasing,
 * even within one millisecond.
 */

export class VersionKeeper {
    private known: Map<string, { sig: string, version: string }> = new Map();
    private lastSec = 0;
    private lastNs = 0;

    constructor(private clock: () => number = Date.now) {}

    private next(): string {
        const ms = this.clock();
        let sec = Math.floor(ms / 1000);
        let ns = (ms - sec * 1000) * 1000000;
        if (sec < this.lastSec || (sec === this.lastSec && ns <= this.lastNs)) {
            sec = this.lastSec;
            ns = this.lastNs + 1;
            if (ns >= 1000000000) { sec++; ns = 0; }
        }
        this.lastSec = sec;
        this.lastNs = ns;
        return sec + ":" + ns;
    }

    /** The resource with its version: the old one while it is unchanged. */
    stamp<T extends { id: string }>(res: T): T & { version: string } {
        const { version: _drop, ...rest } = res as any;
        const sig = JSON.stringify(rest);
        const k = this.known.get(res.id);
        if (k && k.sig === sig) return { ...(rest as any), version: k.version };
        const version = this.next();
        this.known.set(res.id, { sig, version });
        return { ...(rest as any), version };
    }

    /** Forget the ids not in `keep` (removed mirrors). */
    prune(keep: Set<string>) {
        for (const id of Array.from(this.known.keys())) if (!keep.has(id)) this.known.delete(id);
    }

    /** The current time as an IS-05 activation_time. */
    tai(): string { return this.next(); }
}
