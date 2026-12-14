/*
 * Gateway devices: senders of our registry, mirrored as new devices into
 * another registry (5.11).
 *
 * A gateway is one target registry (host:port, set by hand -- DNS-SD would
 * only ever find our own) and one Node, served on a port of its own: a Node
 * is found by host and port alone (IS-04, the Node API path is fixed), so two
 * Nodes on one port would show each other's devices. A device is a name and
 * an ordered list of original senders. Every original becomes a mirror:
 * Source, Flow and Sender of its own, ids derived from the gateway, the
 * device and the original, so they stay the same over restarts; the Sender
 * names its original in the alias-of tag, so tools that know the tag see one
 * stream, not a duplicate multicast. Its SDP and IS-05 /active are copies.
 * An original that is gone leaves its mirror registered, inactive, with what
 * was last known of it.
 *
 * Pure: the manager collects the state, this computes the resources.
 */

import { ALIAS_TAG } from "../senderAlias";

const crypto = require("crypto");

export interface GatewaySender { origin: string; label: string; }
export interface GatewayDevice { id: string; name: string; senders: GatewaySender[]; }
export interface GatewayDef {
    id: string;
    name: string;
    enabled: boolean;
    registry: { host: string; port: number };
    port: number;
    advertise: string;    // the address announced to the other side, "" = the one towards its registry
    devices: GatewayDevice[];
}

/** First port offered for a new gateway. */
export const GATEWAY_FIRST_PORT = 18200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function portOf(v: any): number {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

/** settings.gateways as the rest of the code may trust it: ids, names,
 *  ports and the sender lists cleaned up; anything unusable dropped. */
export function normaliseGateways(raw: any, mkUuid: () => string): GatewayDef[] {
    if (!Array.isArray(raw)) return [];
    const out: GatewayDef[] = [];
    const ids = new Set<string>();
    for (const g of raw) {
        if (!g || typeof g !== "object") continue;
        let id = typeof g.id === "string" && UUID_RE.test(g.id) ? g.id.toLowerCase() : mkUuid();
        if (ids.has(id)) id = mkUuid();
        ids.add(id);
        const devices: GatewayDevice[] = [];
        const devIds = new Set<string>();
        for (const d of Array.isArray(g.devices) ? g.devices : []) {
            if (!d || typeof d !== "object") continue;
            let did = typeof d.id === "string" && UUID_RE.test(d.id) ? d.id.toLowerCase() : mkUuid();
            if (devIds.has(did)) did = mkUuid();
            devIds.add(did);
            const seen = new Set<string>();
            const senders: GatewaySender[] = [];
            for (const s of Array.isArray(d.senders) ? d.senders : []) {
                const origin = typeof s?.origin === "string" ? s.origin.trim().toLowerCase() : "";
                if (!UUID_RE.test(origin) || seen.has(origin)) continue;
                seen.add(origin);
                senders.push({ origin, label: typeof s.label === "string" ? s.label.trim() : "" });
            }
            devices.push({ id: did, name: (typeof d.name === "string" && d.name.trim()) || "Device", senders });
        }
        out.push({
            id,
            name: (typeof g.name === "string" && g.name.trim()) || "Gateway",
            enabled: g.enabled === true,
            registry: { host: typeof g.registry?.host === "string" ? g.registry.host.trim() : "", port: portOf(g.registry?.port) },
            port: portOf(g.port),
            advertise: typeof g.advertise === "string" ? g.advertise.trim() : "",
            devices,
        });
    }
    return out;
}

/** Why a gateway's settings cannot run, "" when they can. `serverPort` is
 *  the crosspoint's own port; ports of the other gateways must differ too. */
export function gatewayProblem(g: GatewayDef, serverPort: number, others: GatewayDef[]): string {
    if (!g.registry.host) return "No registry address.";
    if (!g.registry.port) return "No registry port.";
    if (!g.port) return "No port of its own.";
    if (g.port === serverPort) return "Port " + g.port + " is the crosspoint's own.";
    const clash = others.find((o) => o.id !== g.id && o.port === g.port);
    if (clash) return "Port " + g.port + " is used by gateway " + clash.name + ".";
    return "";
}

/** A name-based UUID (RFC 4122 version 5, SHA-1) -- the same input, the
 *  same id, on every start. */
export function uuidV5(namespace: string, name: string): string {
    const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
    const hash: Buffer = crypto.createHash("sha1").update(Buffer.concat([ns, Buffer.from(name, "utf8")])).digest();
    const b = Buffer.from(hash.subarray(0, 16));
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.toString("hex");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}

/** The ids of one mirror: its own Source, Flow and Sender. */
export function mirrorIds(gatewayId: string, deviceId: string, origin: string): { source: string, flow: string, sender: string } {
    const key = deviceId + "/" + origin;
    return { source: uuidV5(gatewayId, "source/" + key), flow: uuidV5(gatewayId, "flow/" + key), sender: uuidV5(gatewayId, "sender/" + key) };
}

/** What the mirror of one original needs, taken while the original is there
 *  and kept (state/gateways.json) for when it is not. */
export interface OriginSnapshot {
    sender: any;          // the original IS-04 Sender
    flow: any | null;
    source: any | null;
    interfaces: any[];    // the original Node's interfaces its legs are bound to
    clocks: any[];        // the original Node's clock its Source names, [] = none
    sdp: string;          // the original's transport file
    active: any | null;   // the original's IS-05 /active
}

/** The original as it is in our registry now, null when it is not there. */
export function snapshotOrigin(origin: string, st: any): OriginSnapshot | null {
    const sender = st?.senders?.[origin];
    if (!sender) return null;
    const flow = sender.flow_id ? st.flows?.[sender.flow_id] || null : null;
    const source = flow?.source_id ? st.sources?.[flow.source_id] || null : null;
    const device = st.devices?.[sender.device_id];
    const node = device ? st.nodes?.[device.node_id] : null;
    const bindings: string[] = Array.isArray(sender.interface_bindings) ? sender.interface_bindings : [];
    const interfaces = bindings.map((name) => (node?.interfaces || []).find((i: any) => i?.name === name) || { name, chassis_id: null, port_id: name });
    const clock = source?.clock_name ? (node?.clocks || []).find((c: any) => c?.name === source.clock_name) : null;
    const raw = st.sendersManifestDetail?.[origin]?._RAWSDP;
    return {
        sender, flow, source, interfaces,
        clocks: clock ? [clock] : [],
        sdp: typeof raw === "string" ? raw : "",
        active: st.senderActiveData?.[origin] || null,
    };
}

/** Whether a sender can be mirrored: one with an RTP transport file. */
export function mirrorable(sender: any): boolean {
    return typeof sender?.transport === "string" && /^urn:x-nmos:transport:rtp(\.(mcast|ucast))?$/.test(sender.transport);
}

export type MirrorState = "ok" | "offline" | "unknown" | "notrtp" | "nosdp";

export interface GatewayResources {
    node: any;
    devices: any[];
    sources: any[];
    flows: any[];
    senders: any[];
    sdp: { [senderId: string]: string };
    active: { [senderId: string]: any };
    /** per mirror: device, original, mirror sender id and how it is */
    mirrors: { device: string, origin: string, sender: string, label: string, state: MirrorState }[];
}

const FLOW_OWN = new Set(["id", "version", "label", "description", "tags", "source_id", "device_id", "parents"]);
const SOURCE_COPY = ["format", "grain_rate", "channels", "event_type"];

/** IS-04 wants a canonical URL: no default port. */
function url(host: string, port: number, path: string): string {
    const h = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
    return "http://" + h + (port === 80 ? "" : ":" + port) + path;
}

/**
 * The resources of one gateway. `now(id)` = the original's snapshot when it
 * is in our registry, `last(id)` = the one kept from before. Versions are
 * left out (the manager adds them, new ones only where something changed).
 */
export function buildGateway(g: GatewayDef, advertiseHost: string,
                             now: (origin: string) => OriginSnapshot | null,
                             last: (origin: string) => OriginSnapshot | null): GatewayResources {
    const r: GatewayResources = { node: null, devices: [], sources: [], flows: [], senders: [], sdp: {}, active: {}, mirrors: [] };
    const interfaces: any[] = [];
    const ifaceKey = new Map<string, string>();     // original port → our interface name
    const clocks: any[] = [];
    const clockKey = new Map<string, string>();     // original clock → our clock name

    const ourInterface = (i: any): string => {
        const key = (i.chassis_id || "") + "|" + (i.port_id || "") + "|" + (i.name || "");
        let name = ifaceKey.get(key);
        if (!name) {
            name = "port" + (interfaces.length + 1);
            ifaceKey.set(key, name);
            interfaces.push({ name, chassis_id: i.chassis_id ?? null, port_id: i.port_id || i.name || name });
        }
        return name;
    };
    const ourClock = (c: any): string => {
        const key = c.ref_type === "ptp" ? "ptp|" + (c.gmid || "") : "internal";
        let name = clockKey.get(key);
        if (!name) {
            name = "clk" + clocks.length;
            clockKey.set(key, name);
            clocks.push({ ...c, name });
        }
        return name;
    };

    const controls = [
        { href: url(advertiseHost, g.port, "/x-nmos/connection/v1.1/"), type: "urn:x-nmos:control:sr-ctrl/v1.1", authorization: false },
        { href: url(advertiseHost, g.port, "/x-nmos/connection/v1.0/"), type: "urn:x-nmos:control:sr-ctrl/v1.0", authorization: false },
    ];

    for (const d of g.devices) {
        const deviceSenders: string[] = [];
        for (const s of d.senders) {
            const ids = mirrorIds(g.id, d.id, s.origin);
            const fresh = now(s.origin);
            const old = last(s.origin);
            // An original that is switched off may answer its transport
            // file with 404 (IS-05): the mirror keeps the last one.
            const snap = fresh && !fresh.sdp && old?.sdp ? { ...fresh, sdp: old.sdp } : (fresh || old);
            const label = s.label || snap?.sender?.label || "Sender";
            if (!snap) { r.mirrors.push({ device: d.id, origin: s.origin, sender: ids.sender, label, state: "unknown" }); continue; }
            if (!mirrorable(snap.sender)) { r.mirrors.push({ device: d.id, origin: s.origin, sender: ids.sender, label, state: "notrtp" }); continue; }
            if (!snap.sdp) { r.mirrors.push({ device: d.id, origin: s.origin, sender: ids.sender, label, state: "nosdp" }); continue; }
            const present = !!fresh;
            const on = present && snap.sender.subscription?.active !== false && snap.active?.master_enable !== false;

            let sourceId: string | null = null;
            if (snap.source) {
                const src: any = { id: ids.source, label, description: snap.source.description || "", tags: {}, caps: {},
                                   device_id: d.id, parents: [], clock_name: null };
                for (const k of SOURCE_COPY) if (snap.source[k] !== undefined) src[k] = snap.source[k];
                if (snap.source.clock_name && snap.clocks[0]) src.clock_name = ourClock(snap.clocks[0]);
                r.sources.push(src);
                sourceId = ids.source;
            }
            let flowId: string | null = null;
            if (snap.flow && sourceId) {
                const flow: any = { id: ids.flow, label, description: snap.flow.description || "", tags: {},
                                    source_id: sourceId, device_id: d.id, parents: [] };
                for (const k of Object.keys(snap.flow)) if (!FLOW_OWN.has(k)) flow[k] = snap.flow[k];
                r.flows.push(flow);
                flowId = ids.flow;
            }
            const legs = Math.max(1, (snap.interfaces || []).length, Array.isArray(snap.active?.transport_params) ? snap.active.transport_params.length : 0);
            const bindings = Array.from({ length: legs }, (_, i) => ourInterface(snap.interfaces?.[i] || { name: "leg" + (i + 1), chassis_id: null, port_id: "leg" + (i + 1) }));
            r.senders.push({
                id: ids.sender, label, description: "", tags: { [ALIAS_TAG]: [s.origin] },
                flow_id: flowId, transport: snap.sender.transport, device_id: d.id,
                manifest_href: url(advertiseHost, g.port, "/x-nmos/connection/v1.1/single/senders/" + ids.sender + "/transportfile"),
                interface_bindings: bindings, caps: snap.sender.caps && typeof snap.sender.caps === "object" ? snap.sender.caps : {},
                subscription: { receiver_id: null, active: on },
            });
            r.sdp[ids.sender] = snap.sdp;
            r.active[ids.sender] = {
                receiver_id: null,
                master_enable: on,
                activation: { mode: null, requested_time: null, activation_time: snap.active?.activation?.activation_time ?? null },
                transport_params: Array.isArray(snap.active?.transport_params) ? snap.active.transport_params : [],
            };
            deviceSenders.push(ids.sender);
            r.mirrors.push({ device: d.id, origin: s.origin, sender: ids.sender, label, state: present ? "ok" : "offline" });
        }
        r.devices.push({ id: d.id, label: d.name, description: "", tags: {}, type: "urn:x-nmos:device:generic",
                         node_id: g.id, senders: deviceSenders, receivers: [], controls });
    }

    if (interfaces.length === 0) interfaces.push({ name: "port1", chassis_id: null, port_id: "port1" });
    if (clocks.length === 0) clocks.push({ name: "clk0", ref_type: "internal" });
    r.node = {
        id: g.id, label: g.name, description: "Senders mirrored by NMOS Crosspoint", tags: {},
        href: url(advertiseHost, g.port, "/"), caps: {},
        api: { versions: ["v1.3"], endpoints: [{ host: advertiseHost, port: g.port, protocol: "http", authorization: false }] },
        services: [], clocks, interfaces,
    };
    return r;
}

/** IS-05 constraints that hold every parameter at its value: nothing of a
 *  mirror can be changed from the other side. */
export function pinnedConstraints(active: any): any[] {
    const legs: any[] = Array.isArray(active?.transport_params) ? active.transport_params : [];
    return legs.map((tp) => {
        const c: any = {};
        for (const k of Object.keys(tp || {})) {
            const v = tp[k];
            if (v === null || ["string", "number", "boolean"].includes(typeof v)) c[k] = { enum: [v] };
        }
        return c;
    });
}

/**
 * How a PATCH on a mirror's /staged is answered (IS-05 lists 200, 202, 400,
 * 404, 409, 423 and 500 there). Asking for what it is already: 200. A
 * transport parameter it does not have: 400, as the constraints say.
 * Switching it on or off, or a scheduled activation: 500, a failure the
 * constraints cannot express -- the mirror follows its original.
 */
export function stagedPatchAnswer(active: any, body: any, nowTai: string): { status: number, body: any } {
    const fail = (status: number, error: string) => ({ status, body: { code: status, error, debug: null } });
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "The request is not a JSON object.");
    const cur: any[] = Array.isArray(active?.transport_params) ? active.transport_params : [];
    if (body.transport_params !== undefined) {
        if (!Array.isArray(body.transport_params) || body.transport_params.length !== cur.length) {
            return fail(400, "transport_params must have " + cur.length + " leg(s).");
        }
        for (let i = 0; i < cur.length; i++) {
            const want = body.transport_params[i] || {};
            for (const k of Object.keys(want)) {
                if (!(k in (cur[i] || {})) || want[k] !== cur[i][k]) {
                    return fail(400, "This sender mirrors another one and keeps its parameters: " + k + " (leg " + (i + 1) + ") stays " + JSON.stringify(cur[i]?.[k]) + ".");
                }
            }
        }
    }
    if (typeof body.master_enable === "boolean" && body.master_enable !== !!active?.master_enable) {
        return fail(500, "This sender mirrors another one; it is switched " + (body.master_enable ? "on" : "off") + " at its original, not here.");
    }
    const mode = body.activation?.mode ?? null;
    if (mode !== null && mode !== "activate_immediate") {
        return fail(500, "This sender mirrors another one and takes immediate activations only.");
    }
    return { status: 200, body: { ...active, activation: { mode: null, requested_time: null, activation_time: mode ? nowTai : null } } };
}
