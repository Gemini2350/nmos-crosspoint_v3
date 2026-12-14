/*
 * The info card a sender shows on hover in the Crosspoint matrix: what it
 * sends, where to, who takes it, and how it is doing. Every sender gets the
 * same card; a sender with a BCP-008 monitor shows the device's health in
 * the state line, one without says that nothing monitors it -- a missing
 * state must not read as "healthy".
 *
 * Pure: the crosspoint enrichment collects the facts, this composes the
 * text, so the UI only renders.
 */

import { bitrateMbps, formatRate, FlowBitrate } from "./bandwidth";

export type SenderCardTone = "on" | "off" | "ok" | "warn" | "err";

export interface SenderCardRow {
    k: string;                                  // "" continues the row above
    v: string;
    tone?: "dim" | "warn" | "err" | "mono";
}

export interface SenderCard {
    state: string;
    tone: SenderCardTone;
    rows: SenderCardRow[];
}

export interface SenderCardLeg {
    index: number;
    dstIp: string;
    dstPort: string | number;
    srcIp: string;
    off?: boolean;                              // rtp_enabled false: sends nothing
    dup?: boolean;
    dupText?: string;
}

export interface SenderCardInput {
    available: boolean;
    active: boolean;
    transport: string;                          // transportFamily(): rtp, mxl, websocket, mqtt, ""
    format: string;
    codec: string;
    bitrate: FlowBitrate;
    manifestOk: boolean;
    legs: SenderCardLeg[];
    mxl?: { domainId: string, flowId: string } | null;
    is07?: { tag: string, host: string } | null;
    receivers: string[];                        // labels of the receivers taking it now
    bcp008Enabled: boolean;
    monitor?: { status: number, message: string } | null;
}

/** How many receivers are named before "+ N more". */
export const CARD_RECEIVERS = 4;

const STATE_NAMES = ["Inactive", "Healthy", "Partially healthy", "Unhealthy"];
const STATE_TONES: SenderCardTone[] = ["off", "ok", "warn", "err"];

/** The matrix is a quick glance: the BT709 / SDR defaults are dropped
 *  (non-default colorimetry stays), the Details page keeps the full string. */
export function shortFormat(format: string): string {
    return ("" + (format || "")).replace(" BT709", "").replace(" SDR", "").trim();
}

function rateText(bitrate: FlowBitrate): string {
    const mbps = bitrateMbps(bitrate);
    if (mbps === null) return "";
    const max = !!bitrate && typeof bitrate === "object" && bitrate.hint === "max";
    return (max ? "≤ " : "") + formatRate(mbps);
}

function legText(l: SenderCardLeg): string {
    if (!l.dstIp) return l.off ? "off" : "not set";
    const at = l.dstIp + (l.dstPort !== "" && l.dstPort !== null && l.dstPort !== undefined ? ":" + l.dstPort : "");
    // Switched off, the group is only where it would send: no source.
    return l.off ? "off · " + at : at + (l.srcIp ? " ← " + l.srcIp : "");
}

function isMulticast(ip: string): boolean {
    const first = parseInt(("" + ip).split(".")[0], 10);
    return (first >= 224 && first <= 239) || /^ff/i.test("" + ip);
}

function stateOf(i: { available: boolean, active: boolean, bcp008Enabled: boolean, monitor?: { status: number } | null }): { state: string, tone: SenderCardTone, monitored: boolean } {
    const monitored = i.bcp008Enabled && !!i.monitor && typeof i.monitor.status === "number";
    if (!i.available) return { state: "Unavailable", tone: "off", monitored };
    if (monitored) {
        const s = Math.max(0, Math.min(3, i.monitor!.status | 0));
        return { state: STATE_NAMES[s], tone: STATE_TONES[s], monitored };
    }
    return { state: i.active ? "Active" : "Inactive", tone: i.active ? "on" : "off", monitored };
}

function mediaRow(rows: SenderCardRow[], format: string, codec: string, bitrate: FlowBitrate) {
    const media = [shortFormat(format), codec, rateText(bitrate)].filter((x) => !!x);
    if (media.length > 0) rows.push({ k: "Format", v: media.join(" · ") });
}

/** Where the stream is: MXL flow and domain, the IS-07 endpoint, or the
 *  RTP destination per leg (and duplicates of it); a leg switched off
 *  (rtp_enabled false) shows dimmed as "off" with the group it would use. */
function addressRows(rows: SenderCardRow[], i: { transport: string, legs: SenderCardLeg[], mxl?: { domainId: string, flowId: string } | null, is07?: { tag: string, host: string } | null }) {
    if (i.transport === "mxl") {
        rows.push({ k: "MXL flow", v: i.mxl?.flowId || "—", tone: "mono" });
        rows.push({ k: "Domain", v: i.mxl?.domainId || "—", tone: "mono" });
    } else if (i.transport === "websocket" || i.transport === "mqtt") {
        rows.push({ k: "Events", v: i.is07 ? i.is07.tag + " " + i.is07.host : "endpoint not read", tone: i.is07 ? "mono" : "dim" });
    } else if (i.legs.length > 0) {
        const one = i.legs.length === 1;
        for (const l of i.legs) {
            const k = one ? (l.dstIp && !isMulticast(l.dstIp) ? "Unicast" : "Multicast") : "Leg " + (l.index + 1);
            rows.push({ k, v: legText(l), tone: l.off ? "dim" : "mono" });
        }
        for (const l of i.legs) {
            if (l.dup) rows.push({ k: "Duplicate", v: l.dstIp + " also sent by " + (l.dupText || "another active sender"), tone: "warn" });
        }
    }
}

function healthRows(rows: SenderCardRow[], i: { available: boolean, bcp008Enabled: boolean, monitor?: { status: number, message: string } | null }, monitored: boolean) {
    if (i.available && i.bcp008Enabled) {
        if (!monitored) rows.push({ k: "Health", v: "not monitored (no BCP-008)", tone: "dim" });
        else if (i.monitor!.status >= 2 && i.monitor!.message) {
            rows.push({ k: "Message", v: i.monitor!.message, tone: i.monitor!.status === 3 ? "err" : "warn" });
        }
    }
}

export function senderCard(i: SenderCardInput): SenderCard {
    const rows: SenderCardRow[] = [];
    const { state, tone, monitored } = stateOf(i);
    mediaRow(rows, i.format, i.codec, i.bitrate);
    if (i.transport === "mxl" || i.transport === "websocket" || i.transport === "mqtt" || i.legs.length > 0) addressRows(rows, i);
    if (i.available && !i.manifestOk && (i.transport === "rtp" || i.transport === "")) {
        rows.push({ k: "SDP", v: "not readable", tone: "warn" });
    }

    if (i.available) {
        if (i.receivers.length === 0) rows.push({ k: "Receivers", v: "none", tone: "dim" });
        const shown = i.receivers.length > CARD_RECEIVERS ? CARD_RECEIVERS - 1 : CARD_RECEIVERS;
        i.receivers.slice(0, shown).forEach((r, n) => rows.push({ k: n === 0 ? "Receivers" : "", v: r }));
        if (i.receivers.length > shown) rows.push({ k: "", v: "+ " + (i.receivers.length - shown) + " more", tone: "dim" });
    }

    healthRows(rows, i, monitored);
    return { state, tone, rows };
}

export interface ReceiverCardInput {
    available: boolean;
    active: boolean;                            // IS-04 subscription.active
    transport: string;
    format: string;                             // of the connected sender
    codec: string;
    bitrate: FlowBitrate;
    legs: SenderCardLeg[];                      // the connected sender's
    mxl?: { domainId: string, flowId: string } | null;
    is07?: { tag: string, host: string } | null;
    connectedLabel: string;                     // "" = no sender known
    capLimits: string;                          // "\n"-separated, "" = none published
    bcp008Enabled: boolean;
    monitor?: { status: number, message: string } | null;
}

/** The receiver's dialog: what it takes now (from which sender, where the
 *  stream is), what it accepts (BCP-004-01), and its health -- the same
 *  state line and rows as a sender's card. */
export function receiverCard(i: ReceiverCardInput): SenderCard {
    const rows: SenderCardRow[] = [];
    const { state, tone, monitored } = stateOf(i);
    const taking = i.available && i.active;
    if (taking) mediaRow(rows, i.format, i.codec, i.bitrate);
    if (i.available) {
        if (!i.active) rows.push({ k: "From", v: "nothing connected", tone: "dim" });
        else if (i.connectedLabel) rows.push({ k: "From", v: i.connectedLabel });
        else rows.push({ k: "From", v: "a sender the registry does not know", tone: "warn" });
    }
    if (taking && (i.connectedLabel || i.legs.length > 0)) addressRows(rows, i);
    if (i.available) {
        const caps = (i.capLimits || "").split("\n").map((x) => x.trim()).filter((x) => !!x);
        if (caps.length === 0) rows.push({ k: "Accepts", v: "no capabilities published", tone: "dim" });
        caps.forEach((c, n) => rows.push({ k: n === 0 ? "Accepts" : "", v: c }));
    }
    healthRows(rows, i, monitored);
    return { state, tone, rows };
}
