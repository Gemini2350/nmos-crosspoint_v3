/*
 * Runs the gateways of settings.gateways (see gatewayModel.ts): per enabled
 * gateway a Node API on its own port and a registration at its target
 * registry. update() follows our registry: whenever the crosspoint state
 * changes the mirrors are computed again, and what changed (new version) is
 * posted. What is known of each original is kept in state/gateways.json, so
 * a mirror whose original is gone -- also over a restart -- stays registered,
 * inactive.
 */

import { SyncLog } from "../syncLog";
import { GatewayDef, normaliseGateways, gatewayProblem, buildGateway, snapshotOrigin, OriginSnapshot, GatewayResources } from "./gatewayModel";
import { VersionKeeper } from "./gatewayVersions";
import { GatewayNodeApi, ServedResources } from "./gatewayNodeApi";
import { GatewayRegistration, RegistrationState } from "./gatewayRegistration";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dgram = require("dgram");

/** The local address the kernel would use towards host:port (a UDP
 *  "connect" sends nothing); "" when it cannot tell. */
export function localAddressTowards(host: string, port: number): Promise<string> {
    return new Promise((resolve) => {
        let sock: any = null;
        try {
            sock = dgram.createSocket(host.includes(":") ? "udp6" : "udp4");
            sock.on("error", () => { try { sock.close(); } catch (e) {} resolve(""); });
            sock.connect(port, host, () => {
                let a = "";
                try { a = sock.address().address; } catch (e) {}
                try { sock.close(); } catch (e) {}
                resolve(a && a !== "0.0.0.0" && a !== "::" ? a : "");
            });
        } catch (e) { try { sock?.close(); } catch (x) {} resolve(""); }
    });
}

interface Running {
    def: GatewayDef;
    sig: string;                 // what needs a restart when it changes
    keeper: VersionKeeper;
    api: GatewayNodeApi;
    reg: GatewayRegistration | null;
    served: ServedResources | null;
    mirrors: GatewayResources["mirrors"];
    listen: string;              // "" = listening, else why not
    host: string;                // the address the Node announces
}

export interface GatewayStatus {
    id: string;
    name: string;
    enabled: boolean;
    registry: { host: string, port: number };
    port: number;
    advertise: string;           // as set, "" = automatic
    host: string;                // as announced now
    problem: string;             // settings that cannot run
    listen: string;              // port error, "" = fine
    state: RegistrationState;
    error: string;
    devices: { id: string, name: string, senders: { origin: string, label: string, mirror: string, state: string }[] }[];
}

export class GatewayManager {
    static instance: GatewayManager | null = null;

    private defs: GatewayDef[] = [];
    private running: Map<string, Running> = new Map();
    private last: { [origin: string]: OriginSnapshot } = {};
    private lastSig = "";
    private saveTimer: any = null;
    private st: any = null;
    onStatus: () => void = () => {};

    constructor(private settings: any,
                private advertiseHost: () => string,
                private listenAddress: () => string,
                private statePath = "./state/gateways.json") {
        GatewayManager.instance = this;
        try {
            const raw = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
            if (raw && typeof raw.origins === "object") this.last = raw.origins;
            this.lastSig = JSON.stringify(this.last);
        } catch (e) {}
    }

    /** The gateways as settings.json should hold them (ids minted). */
    static normalise(raw: any): GatewayDef[] {
        return normaliseGateways(raw, () => crypto.randomUUID());
    }

    private serverPort(): number { return Number(this.settings?.server?.port) || 0; }

    /** Take the gateways from the settings: start what is new or switched
     *  on, restart what moved (port, registry), stop what is gone or off. */
    async setSettings(settings: any) {
        this.settings = settings;
        this.defs = GatewayManager.normalise(settings?.gateways);
        const want = new Map<string, GatewayDef>();
        for (const g of this.defs) if (g.enabled && !gatewayProblem(g, this.serverPort(), this.defs)) want.set(g.id, g);
        for (const [id, run] of Array.from(this.running.entries())) {
            const g = want.get(id);
            if (!g || this.sigOf(g) !== run.sig) await this.stopOne(id);
            else run.def = g;
        }
        for (const g of Array.from(want.values())) if (!this.running.has(g.id)) await this.startOne(g);
        this.update(this.st);
        this.emit();
    }

    private sigOf(g: GatewayDef): string { return JSON.stringify([g.port, g.registry.host, g.registry.port, g.advertise]); }

    private async startOne(g: GatewayDef) {
        const keeper = new VersionKeeper();
        const run: Running = { def: g, sig: this.sigOf(g), keeper, api: null as any, reg: null, served: null, mirrors: [], listen: "", host: "" };
        run.api = new GatewayNodeApi(() => run.served, () => keeper.tai());
        this.running.set(g.id, run);
        try {
            await run.api.listen(g.port, this.listenAddress());
        } catch (e: any) {
            run.listen = e?.code === "EADDRINUSE" ? "Port " + g.port + " is taken on this host." : (e?.code || e?.message || String(e));
            SyncLog.log("error", "Gateway", g.name + ": cannot listen on port " + g.port + ": " + run.listen);
            return;
        }
        run.host = g.advertise || await localAddressTowards(g.registry.host, g.registry.port) || this.advertiseHost();
        const base = "http://" + (g.registry.host.includes(":") && !g.registry.host.startsWith("[") ? "[" + g.registry.host + "]" : g.registry.host) + ":" + g.registry.port;
        run.reg = new GatewayRegistration(g.name, base, () => run.served, () => this.emit());
        SyncLog.log("info", "Gateway", g.name + ": Node at " + run.host + ":" + g.port + ", registering at " + base + ".");
        this.rebuild(run);
        run.reg.start();
    }

    private async stopOne(id: string) {
        const run = this.running.get(id);
        if (!run) return;
        this.running.delete(id);
        try { if (run.reg) await run.reg.stop(); } catch (e) {}
        try { await run.api.close(); } catch (e) {}
        SyncLog.log("info", "Gateway", run.def.name + ": stopped.");
    }

    async stopAll() {
        for (const id of Array.from(this.running.keys())) await this.stopOne(id);
    }

    /** Our registry changed (crosspoint state update): mirrors again. */
    update(st: any) {
        if (st) this.st = st;
        if (this.running.size === 0) return;
        let changed = false;
        for (const run of Array.from(this.running.values())) {
            if (run.listen) continue;
            if (this.rebuild(run)) { changed = true; run.reg?.sync(); }
        }
        this.keep();
        if (changed) this.emit();
    }

    /** Compute one gateway's resources; true when any version changed. */
    private rebuild(run: Running): boolean {
        const now = (origin: string) => {
            const snap = this.st ? snapshotOrigin(origin, this.st) : null;
            if (snap && snap.sdp) this.last[origin] = snap;
            return snap;
        };
        const res = buildGateway(run.def, run.host || this.advertiseHost(), now, (origin) => this.last[origin] || null);
        const k = run.keeper;
        const served: ServedResources = {
            node: k.stamp(res.node),
            devices: res.devices.map((d) => k.stamp(d)),
            sources: res.sources.map((s) => k.stamp(s)),
            flows: res.flows.map((f) => k.stamp(f)),
            senders: res.senders.map((s) => k.stamp(s)),
            sdp: res.sdp,
            active: res.active,
        };
        k.prune(new Set([served.node.id, ...served.devices.map((x) => x.id), ...served.sources.map((x) => x.id), ...served.flows.map((x) => x.id), ...served.senders.map((x) => x.id)]));
        const versions = (s: ServedResources | null) => s ? JSON.stringify([s.node, s.devices, s.sources, s.flows, s.senders].flat().map((x: any) => x.id + "@" + x.version)) + JSON.stringify([s.sdp, s.active]) : "";
        const changed = versions(served) !== versions(run.served) || JSON.stringify(res.mirrors) !== JSON.stringify(run.mirrors);
        run.served = served;
        run.mirrors = res.mirrors;
        return changed;
    }

    /** Keep what is known of the originals in use, on disk. */
    private keep() {
        const used = new Set<string>();
        for (const g of this.defs) for (const d of g.devices) for (const s of d.senders) used.add(s.origin);
        for (const o of Object.keys(this.last)) if (!used.has(o)) delete this.last[o];
        const sig = JSON.stringify(this.last);
        if (sig === this.lastSig) return;
        this.lastSig = sig;
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            try {
                fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
                const tmp = this.statePath + ".tmp";
                fs.writeFileSync(tmp, JSON.stringify({ origins: this.last }));
                fs.renameSync(tmp, this.statePath);
            } catch (e: any) {
                SyncLog.log("warn", "Gateway", "Could not save " + this.statePath + ": " + (e?.message || e));
            }
        }, 2000);
    }

    private emit() { try { this.onStatus(); } catch (e) {} }

    /** Every gateway as the Setup page and the device window show it. */
    status(): GatewayStatus[] {
        return this.defs.map((g) => {
            const run = this.running.get(g.id);
            const mirrors = run?.mirrors || [];
            return {
                id: g.id, name: g.name, enabled: g.enabled, registry: g.registry, port: g.port,
                advertise: g.advertise, host: run?.host || "",
                problem: gatewayProblem(g, this.serverPort(), this.defs),
                listen: run?.listen || "",
                state: run?.reg ? run.reg.status.state : "off",
                error: run?.reg ? run.reg.status.error : "",
                devices: g.devices.map((d) => ({
                    id: d.id, name: d.name,
                    senders: d.senders.map((s) => {
                        const m = mirrors.find((x) => x.device === d.id && x.origin === s.origin);
                        return { origin: s.origin, label: s.label, mirror: m?.sender || "", state: m ? m.state : (g.enabled ? "unknown" : "off") };
                    }),
                })),
            };
        });
    }
}
