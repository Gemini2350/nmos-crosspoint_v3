/*
 * The address the web server listens on, settings.server.address. Up to 4.94
 * the value was read and never used: the server always listened on every
 * interface. Pure helpers, testable without a network.
 */
import { isIP } from "net";

export const ANY_ADDRESS = "0.0.0.0";

/**
 * The address to listen on and, when the setting cannot be used, why not.
 * Missing or empty is every interface, as it always was. Only IP addresses
 * are taken: a host name could resolve to something else on the next start.
 */
export function listenAddress(value: any): { address: string, problem: string } {
    if (value === undefined || value === null) return { address: ANY_ADDRESS, problem: "" };
    const v = typeof value === "string" ? value.trim() : "";
    if (v === "" && typeof value === "string") return { address: ANY_ADDRESS, problem: "" };
    if (v && isIP(v)) return { address: v, problem: "" };
    return { address: ANY_ADDRESS, problem: "server.address " + JSON.stringify(value) + " is not an IP address" };
}

/** Every interface, IPv4 or IPv6. */
export function isAnyAddress(address: string): boolean {
    return address === "0.0.0.0" || address === "::";
}

/**
 * The address the virtual node has to advertise when the server listens on
 * one address only: its Node API and SDPs are not reachable on any other.
 * "" when the server listens everywhere, on loopback (nobody else could reach
 * it either way), or on an address this host does not have. `interfaces` is
 * os.networkInterfaces().
 */
export function advertisedListenAddress(value: any, interfaces: any): string {
    const { address } = listenAddress(value);
    if (isAnyAddress(address)) return "";
    for (const list of Object.values(interfaces || {})) {
        for (const i of (list as any[]) || []) {
            if (i && i.family === "IPv4" && !i.internal && i.address === address) return address;
        }
    }
    return "";
}
