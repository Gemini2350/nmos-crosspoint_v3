/*
 * Pure helpers for building IS-05 requests. Kept free of state and I/O so the
 * shape of what is sent to a device can be tested without one.
 */

/** IS-05 control types, newest first. v1.2 adds to v1.1 without changing what
 *  a v1.1 client sends or reads, so the newest one a device offers is used. */
export const SR_CTRL_TYPES = [
    { type: "urn:x-nmos:control:sr-ctrl/v1.2", version: "v1.2" },
    { type: "urn:x-nmos:control:sr-ctrl/v1.1", version: "v1.1" },
    { type: "urn:x-nmos:control:sr-ctrl/v1.0", version: "v1.0" },
];

export const TRANSPORT_MXL = "urn:x-nmos:transport:mxl";

/** Every Connection API href of the newest version a device advertises. */
export function selectControlHrefs(controls: any[]): { href: string, version: string }[] {
    if (!Array.isArray(controls)) return [];
    for (const t of SR_CTRL_TYPES) {
        const hrefs = controls
            .filter((c: any) => c && c.type === t.type && typeof c.href === "string")
            .map((c: any) => ({ href: c.href, version: t.version }));
        if (hrefs.length > 0) return hrefs;
    }
    return [];
}

/** The short transport name the crosspoint works with, "" when unknown. */
export function transportKind(urn: string): string {
    switch (urn) {
        case "urn:x-nmos:transport:rtp": return "rtp";
        case "urn:x-nmos:transport:rtp.mcast": return "rtp.mcast";
        case "urn:x-nmos:transport:rtp.ucast": return "rtp";
        case TRANSPORT_MXL: return "mxl";
        case "urn:x-nmos:transport:websocket": return "websocket";
        case "urn:x-nmos:transport:mqtt": return "mqtt";
    }
    return "";
}

/** Joins a Connection API href and a path without doubling the slash. */
export function joinHref(href: string, path: string): string {
    return href.endsWith("/") ? href + path : href + "/" + path;
}

export interface MxlEndpoint {
    flowId: string,
    domainId: string,
}

/**
 * The MXL flow and domain a sender writes, from its IS-05 /active.
 *
 * BCP-007-03 resolves both into /active once the sender is active: the flow is
 * what a receiver opens and the domain is where. Either missing means there is
 * nothing a receiver could be pointed at, which is refused here rather than
 * patched through as nulls a receiver would take as "read nothing".
 */
export function mxlEndpointFromActive(active: any): MxlEndpoint {
    const leg = active?.transport_params?.[0];
    const flowId = leg?.mxl_flow_id;
    const domainId = leg?.mxl_domain_id;
    if (typeof flowId !== "string" || flowId === "" || flowId === "auto") {
        throw new Error("MXL sender has no resolved mxl_flow_id in its active parameters (is it enabled?)");
    }
    if (typeof domainId !== "string" || domainId === "" || domainId === "auto") {
        throw new Error("MXL sender has no resolved mxl_domain_id in its active parameters");
    }
    return { flowId, domainId };
}

/** The flow and domain an MXL sender writes now, or null when its /active
 *  names none or it is switched off. */
export function resolvedMxlEndpoint(active: any): MxlEndpoint | null {
    if (!active || active.master_enable === false) return null;
    try {
        return mxlEndpointFromActive(active);
    } catch (e) {
        return null;
    }
}

/**
 * The staged PATCH connecting an MXL receiver to a sender's flow.
 *
 * No transport_file: MXL has none, and the sender's manifest_href is null.
 *
 * The domain is the sender's when the receiver's constraints allow it (or
 * list no domains at all). When they do not, the receiver is staged with
 * "auto": BCP-007-03 has MXL flows replicated across domains, so a sender and
 * a receiver of the same mxl_flow_id may sit in different ones, and a
 * receiver that cannot use the given domain searches its own for the flow.
 * A receiver that does not support "auto" answers the PATCH itself, and its
 * answer is in the log.
 */
export function buildMxlReceiverPatch(senderId: string | null, endpoint: MxlEndpoint, receiverConstraints: any): any {
    const allowed = receiverConstraints?.[0]?.mxl_domain_id?.enum;
    const reachable = !(Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(endpoint.domainId));
    return {
        sender_id: senderId,
        master_enable: true,
        activation: { mode: "activate_immediate" },
        transport_params: [{ mxl_flow_id: endpoint.flowId, mxl_domain_id: reachable ? endpoint.domainId : "auto" }],
    };
}

/**
 * The staged PATCH disconnecting a receiver, whatever its transport.
 * master_enable false stops it with every leg (IS-07: "a disconnection PATCH
 * should remove the source from the subscriptions list"); the parameters stay
 * as they were, nothing reads them while it is off. rtp_enabled false, as sent
 * up to 4.93, outlived the disconnect: a receiver switched on again afterwards
 * was on and received nothing. Taking the sender_id out is the client's job
 * (IS-05, Interoperability - IS-04).
 */
export function buildDisconnectPatch(): any {
    return {
        sender_id: null,
        master_enable: false,
        activation: { mode: "activate_immediate" },
    };
}

/**
 * How many legs a PATCH's transport_params must have. IS-05 (Behaviour - RTP
 * Transport Type): "MUST have the same number of array elements (or 'legs') as
 * specified in the constraints". `is05` is the resource's own /constraints or
 * /active, both have that number; IS-04 interface_bindings only SHOULD list
 * one interface per leg, so it is what is left when neither was read. 0 =
 * nothing known.
 */
export function legCountOf(is05: any, interfaceBindings: any): number {
    if (Array.isArray(is05) && is05.length > 0) return is05.length;
    if (Array.isArray(is05?.transport_params) && is05.transport_params.length > 0) return is05.transport_params.length;
    return Array.isArray(interfaceBindings) ? interfaceBindings.length : 0;
}

/**
 * The staged PATCH switching a sender on or off without changing where it
 * sends. Off is master_enable alone: it stops the whole sender, every leg
 * (IS-05: "senders should not transmit any media streams"), and rtp_enabled
 * stays what it is per leg. On sets rtp_enabled on every leg of an RTP sender
 * as well, or a sender whose legs were switched off before -- by this
 * crosspoint up to 4.91, too -- would be on and still send nothing.
 *
 * `legCount` is the number of legs its IS-05 /active has; 0 (not read) leaves
 * transport_params out rather than sending a wrong number. Any other sender
 * gets none: rtp_enabled is not one of its parameters (MXL, WebSocket, MQTT),
 * and a device answers a parameter outside its constraints with 400. Takes
 * the IS-04 transport URN.
 */
export function buildSenderEnablePatch(transport: string, legCount: number, disable: boolean): any {
    const patch: any = {
        receiver_id: null,
        master_enable: !disable,
        activation: { mode: "activate_immediate" },
    };
    if (!disable && legCount > 0 && transportKind(transport).startsWith("rtp")) {
        patch.transport_params = Array.from({ length: legCount }, () => ({ rtp_enabled: true }));
    }
    return patch;
}

/**
 * The legs of a sender that is on but sends nothing on them: master_enable
 * true in its IS-05 /active, rtp_enabled false on the leg. Auto-Activate
 * Sender switches them on before a connect, with the on switch's PATCH. []
 * when there is nothing to switch: not RTP, off as a whole (the activation
 * does that), or every leg on.
 */
export function legsSwitchedOff(transport: string, active: any): number[] {
    if (!transportKind(transport).startsWith("rtp")) return [];
    if (active?.master_enable !== true || !Array.isArray(active.transport_params)) return [];
    const off: number[] = [];
    active.transport_params.forEach((tp: any, i: number) => { if (tp?.rtp_enabled === false) off.push(i); });
    return off;
}

/** How many media sections (m= lines) an SDP has, one per RTP leg. */
export function mediaSections(sdp: string): number {
    return typeof sdp === "string" ? (sdp.match(/^m=/gm) || []).length : 0;
}

/** How switching a sender or receiver on or off went, for the page's message. */
export interface ActivationResult {
    ok: boolean;
    message: string;        // why not, "" when ok
    log: number | string;   // id of the log entry
}

/**
 * Did the device do it? IS-05 answers the PATCH with the resource as it is
 * now; one that says 200 and keeps the old master_enable did not. "" = done.
 */
export function masterEnableRefused(wanted: boolean, response: any): string {
    if (typeof response?.master_enable !== "boolean" || response.master_enable === wanted) return "";
    return "answered 200, but its master_enable is still " + response.master_enable + ".";
}

/**
 * Whether the multicast lease manager may give a sender a group. Only an RTP
 * multicast sender takes one: an MXL, WebSocket or MQTT sender has no
 * destination_ip and answers a PATCH carrying one with 400, and its /active
 * never shows a leased group, so every refresh would try again. A unicast RTP
 * sender's destination is its receiver, not a group from the pool.
 */
export function usesMulticastLease(sender: any): boolean {
    const kind = transportKind(sender?.transport);
    return kind === "rtp.mcast" || sender?.transport === "urn:x-nmos:transport:rtp";
}

/** Whether a sender has destination_ip and destination_port to PATCH at all. */
export function hasRtpDestination(sender: any): boolean {
    return transportKind(sender?.transport).startsWith("rtp");
}

export interface SdpLeg {
    multicast_ip: string,
    destination_port: number,
    source_ip: string,
}

/**
 * RTP transport_params, one per receiver leg. A leg the SDP has no media
 * block for is switched off explicitly: strict receivers reject the whole
 * PATCH when a leg is left enabled with nothing to bind to.
 */
export function buildRtpTransportParams(receiverLegCount: number, sdpLegs: SdpLeg[]): any[] {
    const out: any[] = [];
    for (let i = 0; i < receiverLegCount; i++) {
        if (i < sdpLegs.length && sdpLegs[i].multicast_ip) {
            const leg: any = {
                multicast_ip: sdpLegs[i].multicast_ip,
                destination_port: sdpLegs[i].destination_port,
                rtp_enabled: true,
            };
            if (sdpLegs[i].source_ip) { leg.source_ip = sdpLegs[i].source_ip; }
            out.push(leg);
        } else {
            out.push({ rtp_enabled: false });
        }
    }
    return out;
}

// Errors that say the href could not be reached rather than that the device
// refused the request. A node advertises one Connection API under several
// hrefs -- a host name and each address -- and one that does not resolve or
// refuses the connection says nothing about the next.
const UNREACHABLE = new Set([
    "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET",
    "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED",
]);

// Whether a failed request should be retried on the node's next href. A device
// that answered has given its verdict, which is the same behind every href.
export function tryNextControl(e: any): boolean {
    if (e && e.response) return false;
    return UNREACHABLE.has(e && e.code);
}

export const TRANSPORT_WEBSOCKET = "urn:x-nmos:transport:websocket";
export const TRANSPORT_MQTT = "urn:x-nmos:transport:mqtt";

/** Whether a short transport name (transportKind) is one of IS-07's. */
export function isIs07Kind(kind: string): boolean {
    return kind === "websocket" || kind === "mqtt";
}

/** The parameters an IS-07 receiver is staged with, in the receiver's names. */
export type Is07Endpoint = { [param: string]: any };

/** What IS-04 says about a sender, for values its /active leaves out. */
export interface Is07Fallback {
    // The sender's source (IS-04 sender → flow → source_id).
    sourceId?: string,
    // The device's Events API href (urn:x-nmos:control:events).
    eventsHref?: string,
}

function resolvedValue(v: any): boolean {
    return v !== undefined && v !== null && v !== "" && v !== "auto";
}

/**
 * The IS-07 parameters a receiver needs, from the sender's IS-05 /active.
 *
 * IS-07 has no transport file ("Neither of these transport types require a
 * transport file (manifest_href)"). WebSocket: the receiver connects to the
 * sender's connection_uri and subscribes to the source ext_is_07_source_id
 * names. MQTT: the broker the sender publishes to (destination_host/port) is
 * the one the receiver reads from (source_host/port), on the same topics.
 * ext_is_07_rest_api_url points at the source in the Events API, where a late
 * joiner reads the current state.
 *
 * A sender's own values win. Where its /active leaves the source or the
 * Events API out, IS-04 says them: the source of the sender's flow, and the
 * device's Events API href with "sources/{source_id}/" appended (IS-07 Core
 * models 4.5). An unresolved address or topic is refused rather than staged:
 * a receiver would take it as "connect nowhere".
 */
export function is07EndpointFromActive(kind: string, active: any, fallback: Is07Fallback = {}): Is07Endpoint {
    const leg = active?.transport_params?.[0] || {};
    const out: Is07Endpoint = {};
    const copy = (from: string, to: string = from) => { if (resolvedValue(leg[from])) { out[to] = leg[from]; } };
    let restUrl = resolvedValue(leg.ext_is_07_rest_api_url) ? leg.ext_is_07_rest_api_url : "";
    if (!restUrl && fallback.eventsHref && fallback.sourceId) {
        restUrl = joinHref(fallback.eventsHref, "sources/" + fallback.sourceId + "/");
    }
    if (kind === "websocket") {
        if (!resolvedValue(leg.connection_uri)) {
            throw new Error("WebSocket sender has no resolved connection_uri in its active parameters (is it enabled?)");
        }
        copy("connection_uri");
        copy("connection_authorization");
        const sourceId = resolvedValue(leg.ext_is_07_source_id) ? leg.ext_is_07_source_id : (fallback.sourceId || "");
        if (sourceId) { out.ext_is_07_source_id = sourceId; }
    } else if (kind === "mqtt") {
        if (!resolvedValue(leg.destination_host)) {
            throw new Error("MQTT sender has no resolved destination_host (broker) in its active parameters (is it enabled?)");
        }
        if (!resolvedValue(leg.broker_topic)) {
            throw new Error("MQTT sender has no broker_topic in its active parameters");
        }
        copy("destination_host", "source_host");
        copy("destination_port", "source_port");
        copy("broker_protocol");
        copy("broker_authorization");
        copy("broker_topic");
        // null is a value here: "not using a connection status topic". A
        // receiver keeping the previous sender's topic would read the wrong
        // status.
        out.connection_status_broker_topic = resolvedValue(leg.connection_status_broker_topic) ? leg.connection_status_broker_topic : null;
    } else {
        throw new Error("Not an IS-07 transport: " + (kind || "unknown"));
    }
    if (restUrl) { out.ext_is_07_rest_api_url = restUrl; }
    return out;
}

/**
 * The staged PATCH connecting an IS-07 receiver to a sender.
 *
 * Only parameters the receiver lists in its /constraints go out: a receiver
 * answers one outside them with 400 (IS-07 lets a receiver list the ext_
 * parameters with "an empty constraint object"). Without constraints the
 * IS-05 core parameters go out and IS-07's own ext_ ones stay back. No
 * transport_file: IS-07 has none.
 */
export function buildIs07ReceiverPatch(senderId: string | null, endpoint: Is07Endpoint, receiverConstraints: any, legCount: number): any {
    const allowed = receiverConstraints?.[0];
    const known = allowed && typeof allowed === "object" && !Array.isArray(allowed);
    const params: any = {};
    for (const k of Object.keys(endpoint)) {
        if (known ? !(k in allowed) : k.startsWith("ext_")) continue;
        params[k] = endpoint[k];
    }
    const transport_params: any[] = [params];
    for (let i = 1; i < Math.max(1, legCount); i++) { transport_params.push({}); }
    return {
        sender_id: senderId,
        master_enable: true,
        activation: { mode: "activate_immediate" },
        transport_params,
    };
}
