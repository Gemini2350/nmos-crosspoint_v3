// Gateways (5.11): senders of this registry mirrored as devices into another
// registry. The server keeps the gateways and how they are doing in the
// "gateways" sync object; the pages only show it and send the changes.
import ServerConnector from "./ServerConnector/ServerConnectorService";

export interface GatewaySender { origin: string; label: string; mirror: string; state: string; }
export interface GatewayDevice { id: string; name: string; senders: GatewaySender[]; }
export interface Gateway {
    id: string;
    name: string;
    enabled: boolean;
    registry: { host: string, port: number };
    port: number;
    advertise: string;      // as set, "" = automatic
    host: string;           // as announced now
    problem: string;        // settings that cannot run
    listen: string;         // its port could not be opened
    state: "off" | "registering" | "registered" | "error";
    error: string;
    devices: GatewayDevice[];
}

/** How a mirror is doing, in words. */
export const MIRROR_STATE: { [k: string]: string } = {
    ok: "mirrored",
    offline: "original offline – stays, inactive",
    unknown: "original not seen yet",
    notrtp: "not mirrored: no RTP transport file",
    nosdp: "not mirrored: no SDP read yet",
    off: "gateway off",
};
export function mirrorTone(state: string): "ok" | "warn" | "err" | "off" {
    if (state === "ok") return "ok";
    if (state === "offline" || state === "unknown" || state === "nosdp") return "warn";
    if (state === "notrtp") return "err";
    return "off";
}

/** The status line of a gateway: dot colour and words. */
export function gatewayLine(g: Gateway): { tone: "ok" | "warn" | "err" | "off", text: string } {
    if (!g.enabled) return { tone: "off", text: "off" };
    if (g.problem) return { tone: "err", text: g.problem };
    if (g.listen) return { tone: "err", text: g.listen };
    if (g.state === "registered") return { tone: "ok", text: "registered" + (g.host ? " · announced as " + g.host + ":" + g.port : "") };
    if (g.state === "error") return { tone: "err", text: "registration failed: " + (g.error || "no answer") };
    return { tone: "warn", text: "registering…" };
}

export function offlineCount(d: GatewayDevice): number {
    return d.senders.filter((s) => s.state !== "ok").length;
}

/** "Device / Sender" for every sender of the crosspoint state, by NMOS id. */
export function senderNames(crosspointState: any): { [uuid: string]: string } {
    const out: { [uuid: string]: string } = {};
    for (const dev of crosspointState?.devices || []) {
        const devName = dev.displayLabel || dev.alias || dev.name || "";
        for (const list of Object.values(dev.senders || {}) as any[]) {
            for (const f of Array.isArray(list) ? list : []) {
                if (typeof f?.id === "string" && f.id.startsWith("nmos_")) {
                    out[f.id.slice(5)] = (devName ? devName + " / " : "") + (f.alias || f.name || "");
                }
            }
        }
    }
    return out;
}

/** Whether a sender of the crosspoint state can be mirrored: RTP, with a transport file. */
export function mirrorable(flow: any): boolean {
    return typeof flow?.id === "string" && flow.id.startsWith("nmos_") && flow.capabilities?.transport === "rtp";
}

function answer(p: Promise<any>): Promise<any> {
    return p.then((r: any) => r?.data || {}).catch((e: any) => { throw new Error(e?.message || "No answer from the server."); });
}

export function saveGateway(g: { id?: string, name: string, enabled: boolean, registryHost: string, registryPort: number | string, port: number | string, advertise: string }) {
    return answer(ServerConnector.post("gatewaySave", g));
}
export function deleteGateway(id: string) {
    return answer(ServerConnector.post("gatewayDelete", { id }));
}
export function saveGatewayDevice(d: { id?: string, gatewayId: string, name: string, senders: { origin: string, label: string }[] }) {
    return answer(ServerConnector.post("gatewayDeviceSave", d));
}
export function deleteGatewayDevice(id: string) {
    return answer(ServerConnector.post("gatewayDeviceDelete", { id }));
}
