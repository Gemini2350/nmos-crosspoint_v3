// IS-04 v1.3 "Discovery: Peer-to-Peer Operation": without a registry, Nodes
// announce their Node API via mDNS as _nmos-node._tcp. In peer-to-peer mode
// the announcement carries the TXT records ver_slf, ver_src, ver_flw,
// ver_dvc, ver_snd and ver_rcv, one counter per Node API resource, raised
// whenever that resource changes. A controller reads the resources from
// the Node API and reads one again only when its counter changes ("SHOULD
// not re-poll remote Nodes on a timer"). When a Query API becomes
// available, the controller switches back to it.
//
// The crosspoint does this only while no Query API is connected: as soon as
// one registry subscription is open, peer-to-peer stops.

import axios from "axios";
import { SyncLog } from "./syncLog";

export const NODE_SERVICE = "_nmos-node._tcp";

/** TXT record → Node API resource (IS-04, Discovery: Peer-to-Peer). */
export const VER_KEYS: { [key: string]: string } = {
    ver_slf: "self",
    ver_dvc: "devices",
    ver_src: "sources",
    ver_flw: "flows",
    ver_snd: "senders",
    ver_rcv: "receivers",
};
/** The order resources are read in when a Node is new. */
export const NODE_RESOURCES = ["self", "devices", "sources", "flows", "senders", "receivers"];

/** Startup: the registry discovery gets this long before peer-to-peer. */
export const START_GRACE_MS = 20000;
/** After a registry was lost: a reconnect usually happens well within this. */
export const LOSS_GRACE_MS = 30000;
/** A Node not announced for this long is gone (we ask every 20 s). */
export const NODE_MAX_AGE_MS = 90000;
/** Node API reads at the same time, all Nodes together. */
export const MAX_PARALLEL = 4;

export interface NodeAnnouncement {
    /** Usable by us. */
    ok: boolean;
    /** Carries the ver_ records: the Node is in peer-to-peer mode. */
    peer: boolean;
    /** TXT api_ver, split. */
    versions: string[];
    /** The Node API version we read: the first of `wanted` it offers. */
    version: string;
    /** resource → its ver_ value. */
    ver: { [resource: string]: string };
    /** Why not usable. */
    why: string;
    /** Breaks a MUST of IS-04, not just a choice we cannot follow. */
    fault: boolean;
}

/**
 * Reads the TXT records of a _nmos-node._tcp announcement. api_proto and
 * api_ver are a MUST, api_auth too from v1.3 on. Only a Node that carries
 * the ver_ records is in peer-to-peer mode; one without them is registered
 * somewhere (a v1.2 Node announces itself either way) and is left alone.
 * `wanted` lists the Node API versions we read, the preferred one first.
 */
export function readNodeAnnouncement(txt: { [key: string]: string }, wanted: string[]): NodeAnnouncement {
    const no = (why: string, fault: boolean, peer = false): NodeAnnouncement =>
        ({ ok: false, peer, versions: [], version: "", ver: {}, why, fault });
    const versions = ("api_ver" in txt) ? txt.api_ver.split(",").map((v) => v.trim()).filter((v) => v) : [];
    const missing = ["api_proto", "api_ver"].filter((k) => !(k in txt));
    if (!("api_auth" in txt) && versions.some((v) => versionAtLeast(v, 1, 3))) {
        missing.push("api_auth");
    }
    const verKeys = Object.keys(VER_KEYS);
    const present = verKeys.filter((k) => k in txt);
    if (present.length === 0) {
        return no("not in peer-to-peer mode (no ver_ TXT records)", false);
    }
    if (present.length < verKeys.length) {
        missing.push(...verKeys.filter((k) => !(k in txt)));
    }
    if (missing.length > 0) {
        return no("no TXT " + missing.join(", ") + " (IS-04 requires " + (missing.length === 1 ? "it" : "them") + ")", true, true);
    }
    const proto = txt.api_proto.toLowerCase();
    if (proto !== "http" && proto !== "https") {
        return no("TXT api_proto \"" + txt.api_proto + "\" is neither http nor https", true, true);
    }
    const auth = ("api_auth" in txt) ? txt.api_auth.toLowerCase() : "false";
    if (auth !== "true" && auth !== "false") {
        return no("TXT api_auth \"" + txt.api_auth + "\" is neither true nor false", true, true);
    }
    if (proto === "https") {
        return no("https only, which the crosspoint does not speak", false, true);
    }
    if (auth === "true") {
        return no("needs authorization (IS-10), which the crosspoint does not do", false, true);
    }
    const version = wanted.find((v) => versions.includes(v)) || "";
    if (!version) {
        return no("offers " + (versions.join(",") || "no version") + ", none of " + wanted.join(","), false, true);
    }
    const ver: { [resource: string]: string } = {};
    for (const k of verKeys) { ver[VER_KEYS[k]] = txt[k]; }
    return { ok: true, peer: true, versions, version, ver, why: "", fault: false };
}

function versionAtLeast(v: string, major: number, minor: number): boolean {
    const m = /^v(\d+)\.(\d+)$/.exec(v);
    if (!m) return false;
    const a = Number(m[1]), b = Number(m[2]);
    return a > major || (a === major && b >= minor);
}

/** The resources whose ver_ counter differs, in reading order. */
export function changedResources(before: { [resource: string]: string }, after: { [resource: string]: string }): string[] {
    return NODE_RESOURCES.filter((r) => before[r] !== after[r]);
}

/**
 * How long until peer-to-peer may start: 0 = now, -1 = not at all (switched
 * off, or a Query API is connected). The wait counts from the start of the
 * server, or from the moment the last registry connection was lost.
 */
export function peerToPeerWait(i: { enabled: boolean, registryConnected: boolean, now: number, startedAt: number, lastRegistryAt: number }): number {
    if (!i.enabled || i.registryConnected) return -1;
    const due = i.lastRegistryAt > 0 ? i.lastRegistryAt + LOSS_GRACE_MS : i.startedAt + START_GRACE_MS;
    return Math.max(0, due - i.now);
}

/** The Node API URL of one resource, without a trailing slash (IS-04 APIs). */
export function nodeApiUrl(ip: string, port: number, version: string, resource: string): string {
    const host = ip.includes(":") ? "[" + ip + "]" : ip;
    return "http://" + host + ":" + port + "/x-nmos/node/" + version + "/" + resource;
}

// ---- The running part ----------------------------------------------------

/** What peer-to-peer needs from the registry connector. */
export interface PeerSink {
    /** Feed resources in like registry grains; an item without post removes. */
    apply(type: string, items: { path: string, post?: any }[], source: string, version: string): void;
    /** The ids of one type that came from `source`. */
    idsOf(type: string, source: string): string[];
    /** The `version` of what `source` gave us for this id, or "". */
    versionOf(type: string, id: string, source: string): string;
    /** A Query API subscription is open. */
    registryConnected(): boolean;
    /** Peer-to-peer is switched on in Setup. */
    enabled(): boolean;
    /** Node API versions we read, preferred first. */
    wantedVersions(): string[];
    /** Ask via mDNS for _nmos-node._tcp now. */
    query(): void;
    /** Our own virtual Node's resources, or null when it is off. */
    localResources(): { node: any, devices: any[], sources: any[], flows: any[], senders: any[] } | null;
    /** The status changed (for the Setup page). */
    changed(): void;
}

interface PeerNode {
    instance: string;
    name: string;
    ip: string;
    port: number;
    version: string;
    ver: { [resource: string]: string };
    source: string;
    expiry: any;
    reading: Set<string>;
    again: Set<string>;
    label: string;
}

export const LOCAL_SOURCE = "p2p:local";

/** mDNS names compare case-insensitively, a trailing dot or not. */
function keyOf(instance: string): string {
    return ("" + instance).toLowerCase().replace(/\.$/, "");
}

export class PeerDiscovery {
    active = false;
    private startedAt = Date.now();
    /** When the last registry connection was lost (0 = never had one). */
    private lastRegistryAt = 0;
    private registryUp = false;
    private wakeTimer: any = null;
    private nodes: Map<string, PeerNode> = new Map();
    private logged: Set<string> = new Set();
    private running = 0;
    private waiting: (() => void)[] = [];

    constructor(private sink: PeerSink) {}

    /** Re-decide on/off: on every registry connect / disconnect and Setup change. */
    evaluate() {
        const now = Date.now();
        const registryConnected = this.sink.registryConnected();
        // The wait after a loss counts from the loss itself, not from when
        // the registry was connected.
        if (registryConnected) { this.registryUp = true; }
        else if (this.registryUp) { this.registryUp = false; this.lastRegistryAt = now; }
        const wait = peerToPeerWait({ enabled: this.sink.enabled(), registryConnected, now, startedAt: this.startedAt, lastRegistryAt: this.lastRegistryAt });
        if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }
        if (wait < 0) {
            if (this.active) {
                // Switched off in Setup: nothing will replace what we read,
                // so it goes now. A registry instead brings its own data;
                // what it does not have goes with its first re-sync.
                this.stop(registryConnected ? "Query API connected" : "Switched off in Setup", !registryConnected);
            }
            return;
        }
        if (this.active) return;
        if (wait === 0) { this.start(); return; }
        this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this.evaluate(); }, wait);
    }

    private start() {
        this.active = true;
        this.logged.clear();
        SyncLog.log("info", "NMOS", "No Query API connected — peer-to-peer on: reading the Nodes announced via mDNS (" + NODE_SERVICE + ").");
        this.localChanged();
        this.sink.query();
        this.sink.changed();
    }

    private stop(reason: string, drop: boolean) {
        this.active = false;
        const sources = Array.from(this.nodes.values()).map((n) => n.source);
        for (const n of Array.from(this.nodes.values())) { if (n.expiry) clearTimeout(n.expiry); }
        this.nodes.clear();
        this.waiting = [];
        if (drop) {
            for (const s of [...sources, LOCAL_SOURCE]) { this.removeSource(s); }
        }
        SyncLog.log("info", "NMOS", reason + " — peer-to-peer off.");
        this.sink.changed();
    }

    /** For the Setup page. */
    status() {
        return {
            enabled: this.sink.enabled(),
            active: this.active,
            nodes: Array.from(this.nodes.values()).map((n) => ({ name: n.label || n.name, ip: n.ip, port: n.port, version: n.version })),
        };
    }

    knows(instance: string): boolean {
        return this.nodes.has(keyOf(instance));
    }

    /** One _nmos-node._tcp instance with its SRV, A and TXT records. */
    announced(instance: string, ip: string, port: number, txt: { [key: string]: string }) {
        if (!this.active) return;
        const key = keyOf(instance);
        const name = instance.replace(/\._nmos-node\._tcp\.local\.?$/i, "");
        const a = readNodeAnnouncement(txt, this.sink.wantedVersions());
        let node = this.nodes.get(key);
        if (!a.ok) {
            const msg = "Peer-to-peer: not reading " + name + " (" + ip + ":" + port + "): " + a.why;
            if (!this.logged.has(msg)) {
                this.logged.add(msg);
                SyncLog.log(a.fault ? "warning" : "info", "NMOS", msg);
            }
            // Withdrawn ver_ records: the Node registered somewhere we do not
            // read, so what we have of it is no longer kept up to date.
            if (node) { this.forget(key, "left peer-to-peer mode"); }
            return;
        }
        if (node && (node.ip !== ip || node.port !== port || node.version !== a.version)) {
            this.forget(key, "moved to " + ip + ":" + port);
            node = undefined;
        }
        if (!node) {
            node = { instance, name, ip, port, version: a.version, ver: a.ver, source: "p2p:" + ip + ":" + port,
                expiry: null, reading: new Set(), again: new Set(), label: "" };
            this.nodes.set(key, node);
            SyncLog.log("info", "NMOS", "Peer-to-peer: Node " + name + " at " + ip + ":" + port + " (" + a.version + ").");
            this.touch(node);
            for (const r of NODE_RESOURCES) { this.read(node, r); }
            this.sink.changed();
            return;
        }
        this.touch(node);
        const changed = changedResources(node.ver, a.ver);
        node.ver = a.ver;
        for (const r of changed) { this.read(node, r); }
    }

    /** A TXT record alone: a Node announcing a changed counter. */
    txtUpdated(instance: string, txt: { [key: string]: string }) {
        const node = this.nodes.get(keyOf(instance));
        if (!this.active || !node) return;
        this.announced(node.instance, node.ip, node.port, txt);
    }

    /** mDNS goodbye (TTL 0). */
    goodbye(instance: string) {
        const key = keyOf(instance);
        if (this.nodes.has(key)) { this.forget(key, "said goodbye"); }
    }

    /** Our own virtual Node changed (or was switched on / off). */
    localChanged() {
        if (!this.active) return;
        const res = this.sink.localResources();
        if (!res || !res.node) { this.removeSource(LOCAL_SOURCE); return; }
        const lists: { [type: string]: any[] } = {
            nodes: [res.node], devices: res.devices, sources: res.sources, flows: res.flows, senders: res.senders, receivers: [],
        };
        for (const type of Object.keys(lists)) {
            this.replace(type, lists[type], LOCAL_SOURCE, "p2p/local");
        }
    }

    private touch(node: PeerNode) {
        if (node.expiry) clearTimeout(node.expiry);
        const key = keyOf(node.instance);
        node.expiry = setTimeout(() => this.forget(key, "not announced for " + Math.round(NODE_MAX_AGE_MS / 1000) + " s"), NODE_MAX_AGE_MS);
    }

    private forget(key: string, why: string) {
        const node = this.nodes.get(key);
        if (!node) return;
        if (node.expiry) clearTimeout(node.expiry);
        this.nodes.delete(key);
        SyncLog.log("info", "NMOS", "Peer-to-peer: Node " + node.name + " " + why + ".");
        this.removeSource(node.source);
        this.sink.changed();
    }

    private removeSource(source: string) {
        // Dependants first, the Node last, like a Node deregistering.
        for (const type of ["receivers", "senders", "flows", "sources", "devices", "nodes"]) {
            const ids = this.sink.idsOf(type, source);
            if (ids.length > 0) { this.sink.apply(type, ids.map((path) => ({ path })), source, "p2p"); }
        }
    }

    /** Puts `list` in place of what `source` had of `type`. */
    private replace(type: string, list: any[], source: string, version: string) {
        const items: { path: string, post?: any }[] = [];
        const keep = new Set<string>();
        for (const r of Array.isArray(list) ? list : []) {
            if (!r || typeof r.id !== "string") continue;
            keep.add(r.id);
            // Unchanged (same IS-04 version): passing it on again would
            // re-read its SDP and IS-05 state for nothing.
            if (typeof r.version === "string" && r.version && this.sink.versionOf(type, r.id, source) === r.version) continue;
            items.push({ path: r.id, post: r });
        }
        for (const id of this.sink.idsOf(type, source)) {
            if (!keep.has(id)) items.push({ path: id });
        }
        if (items.length > 0) { this.sink.apply(type, items, source, version); }
    }

    /** Reads one resource of a Node; one more time if it changed meanwhile. */
    private read(node: PeerNode, resource: string) {
        if (node.reading.has(resource)) { node.again.add(resource); return; }
        node.reading.add(resource);
        this.slot(async () => {
            const key = keyOf(node.instance);
            try {
                const url = nodeApiUrl(node.ip, node.port, node.version, resource);
                const r = await axios.get(url, { timeout: 10000, maxRedirects: 3 });
                if (!this.active || this.nodes.get(key) !== node) return;
                if (resource === "self") {
                    if (r.data && typeof r.data.label === "string" && r.data.label !== node.label) {
                        node.label = r.data.label;
                        this.sink.changed();
                    }
                    this.replace("nodes", r.data ? [r.data] : [], node.source, "p2p/" + node.version);
                } else {
                    this.replace(resource, Array.isArray(r.data) ? r.data : [], node.source, "p2p/" + node.version);
                }
                this.logged.delete("read " + key + " " + resource);
            } catch (e: any) {
                const tag = "read " + key + " " + resource;
                if (!this.logged.has(tag)) {
                    this.logged.add(tag);
                    SyncLog.log("warning", "NMOS", "Peer-to-peer: Node API of " + node.name + ": GET /" + resource + " failed: " + (e?.message || e));
                }
            } finally {
                node.reading.delete(resource);
                if (node.again.delete(resource) && this.nodes.get(key) === node) { this.read(node, resource); }
            }
        });
    }

    private slot(job: () => Promise<void>) {
        const run = () => {
            this.running++;
            job().finally(() => {
                this.running--;
                const next = this.waiting.shift();
                if (next) next();
            });
        };
        if (this.running < MAX_PARALLEL) run(); else this.waiting.push(run);
    }
}
