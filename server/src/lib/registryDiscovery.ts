// What a DNS-SD announcement of an NMOS registry API says, read as IS-04
// v1.3 "Discovery: Registered Operation" asks: the Query API is announced as
// _nmos-query._tcp, the Registration API as _nmos-register._tcp (and, for
// v1.2 and earlier, _nmos-registration._tcp). Each announcement MUST carry
// the TXT records api_proto, api_ver, api_auth and pri; a client orders the
// APIs by pri and filters out those that do not support its API version,
// protocol and authorization mode.

export const QUERY_SERVICES = ["_nmos-query._tcp"];
export const REGISTER_SERVICES = ["_nmos-register._tcp", "_nmos-registration._tcp"];

/** The TXT character-strings of an announcement ("key=value"), as a map.
 *  DNS hands them over as strings, mDNS as Buffers. Keys compare in lower
 *  case (RFC 6763 6.4); a key without "=" has the value "". */
export function parseTxt(strings: any[]): { [key: string]: string } {
    const out: { [key: string]: string } = {};
    for (const raw of Array.isArray(strings) ? strings : []) {
        const s = Buffer.isBuffer(raw) ? raw.toString("utf8") : "" + raw;
        if (!s) continue;
        const eq = s.indexOf("=");
        const key = (eq < 0 ? s : s.slice(0, eq)).trim().toLowerCase();
        if (!key || key in out) continue;      // RFC 6763 6.4: the first one counts
        out[key] = eq < 0 ? "" : s.slice(eq + 1).trim();
    }
    return out;
}

export interface Announcement {
    /** Usable by us. */
    ok: boolean;
    /** TXT pri: 0 is the highest priority. */
    pri: number;
    /** TXT api_ver, split. */
    versions: string[];
    /** Why not usable. */
    why: string;
    /** The announcement breaks a MUST of IS-04 (a missing or broken TXT
     *  record), not just a choice we cannot follow (https, authorization,
     *  other API versions). */
    fault: boolean;
}

/**
 * Reads the TXT records of one announcement and decides whether we can use
 * the API: it has to speak http, need no authorization, and offer one of
 * the `wanted` API versions. api_auth is a MUST since v1.3; an API that
 * offers v1.2 and earlier only may leave it out.
 */
export function readAnnouncement(txt: { [key: string]: string }, wanted: string[]): Announcement {
    const no = (why: string, fault: boolean): Announcement => ({ ok: false, pri: NaN, versions: [], why, fault });
    const missing = ["api_proto", "api_ver", "pri"].filter((k) => !(k in txt));
    const versions = ("api_ver" in txt) ? txt.api_ver.split(",").map((v) => v.trim()).filter((v) => v) : [];
    if (!("api_auth" in txt) && versions.some((v) => /^v(\d+)\.(\d+)$/.test(v) && versionAtLeast(v, 1, 3))) {
        missing.push("api_auth");
    }
    if (missing.length > 0) {
        return no("no TXT " + missing.join(", ") + " (IS-04 requires " + (missing.length === 1 ? "it" : "them") + ")", true);
    }
    if (!/^-?\d+$/.test(txt.pri)) {
        return no("TXT pri \"" + txt.pri + "\" is not an integer", true);
    }
    const pri = Number.parseInt(txt.pri, 10);
    const proto = txt.api_proto.toLowerCase();
    if (proto !== "http" && proto !== "https") {
        return no("TXT api_proto \"" + txt.api_proto + "\" is neither http nor https", true);
    }
    const auth = ("api_auth" in txt) ? txt.api_auth.toLowerCase() : "false";
    if (auth !== "true" && auth !== "false") {
        return no("TXT api_auth \"" + txt.api_auth + "\" is neither true nor false", true);
    }
    if (proto === "https") {
        return { ok: false, pri, versions, why: "https only, which the crosspoint does not speak", fault: false };
    }
    if (auth === "true") {
        return { ok: false, pri, versions, why: "needs authorization (IS-10), which the crosspoint does not do", fault: false };
    }
    if (!versions.some((v) => wanted.includes(v))) {
        return { ok: false, pri, versions, why: "offers " + (versions.join(",") || "no version") + ", none of " + wanted.join(","), fault: false };
    }
    return { ok: true, pri, versions, why: "", fault: false };
}

function versionAtLeast(v: string, major: number, minor: number): boolean {
    const m = /^v(\d+)\.(\d+)$/.exec(v);
    if (!m) return false;
    const a = Number(m[1]), b = Number(m[2]);
    return a > major || (a === major && b >= minor);
}

export interface FoundApi {
    ip: string;
    port: number;
    priority: number;
    source: "mdns" | "dnssd" | "static";
    domain: string;
    seen: number;
}

/** Ranks discovery sources: a static entry beats unicast DNS-SD, which
 *  beats mDNS. */
export function sourceRank(source: string): number {
    return source === "static" ? 3 : source === "dnssd" ? 2 : 1;
}

/**
 * The API to use of those found: of the best-ranked source, the lowest
 * priority number; on a tie the one found first (a stable choice, so the
 * virtual Node does not hop between equal registries). Entries not seen for
 * `maxAgeMs` are dropped from `found` first: their announcement is gone.
 */
export function pickApi(found: Map<string, FoundApi>, now: number, maxAgeMs: number): FoundApi | null {
    let best: FoundApi | null = null;
    for (const [key, api] of Array.from(found.entries())) {
        if (now - api.seen > maxAgeMs) { found.delete(key); continue; }
        if (!best) { best = api; continue; }
        const r = sourceRank(api.source) - sourceRank(best.source);
        if (r > 0 || (r === 0 && api.priority < best.priority)) best = api;
    }
    return best;
}
