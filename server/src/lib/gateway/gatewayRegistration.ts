/*
 * Registers one gateway's Node at its target registry (IS-04 Registration
 * API v1.3) and keeps it alive, like the virtual Node's registration: node
 * first, then devices, sources, flows, senders; a heartbeat every 5 s; a 404
 * on it = the registry forgot the Node, so everything again; every 60 s all
 * resources again in case one got lost; removed resources DELETEd children
 * first; switching off DELETEs the Node.
 */

import { SyncLog } from "../syncLog";

const axios = require("axios");

export interface RegisteredResources { node: any; devices: any[]; sources: any[]; flows: any[]; senders: any[]; }

export type RegistrationState = "off" | "registering" | "registered" | "error";

const HEARTBEAT_MS = 5000;
const RESYNC_TICKS = 12;
const TIMEOUT_MS = 4000;

export class GatewayRegistration {
    status: { state: RegistrationState, error: string, target: string } = { state: "off", error: "", target: "" };
    private running = false;
    private gen = 0;
    private timer: any = null;
    private inFlight = false;
    private again = false;
    private posted: { [plural: string]: Set<string> } = { senders: new Set(), flows: new Set(), sources: new Set(), devices: new Set() };
    private postedVersion: Map<string, string> = new Map();
    private nodeId = "";

    constructor(private label: string, private base: string,
                private resources: () => RegisteredResources | null,
                private onStatus: () => void,
                private heartbeatMs = HEARTBEAT_MS) {}

    private api(): string { return this.base + "/x-nmos/registration/v1.3"; }

    private setStatus(next: Partial<GatewayRegistration["status"]>) {
        const merged = { ...this.status, ...next };
        if (JSON.stringify(merged) === JSON.stringify(this.status)) return;
        this.status = merged;
        try { this.onStatus(); } catch (e) {}
    }

    private static describe(e: any): string {
        const st = e?.response?.status;
        if (st) {
            const body = e.response.data;
            const msg = body && typeof body === "object" ? (body.error || body.debug || "") : "";
            return "HTTP " + st + (msg ? ": " + String(msg).slice(0, 200) : "");
        }
        return e?.code || e?.message || String(e);
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.gen++;
        const myGen = this.gen;
        this.setStatus({ state: "registering", error: "", target: this.base });
        this.sync(true);
        let tick = 0;
        this.timer = setInterval(() => {
            if (myGen !== this.gen) return;
            tick++;
            this.heartbeat(myGen, tick % RESYNC_TICKS === 0);
        }, this.heartbeatMs);
    }

    /** POST what changed (`all`: everything) and DELETE what is gone. Calls
     *  while one runs are folded into one more run after it. */
    sync(all = false) {
        if (!this.running) return;
        if (this.inFlight) { this.again = true; if (all) this.postedVersion.clear(); return; }
        if (all) this.postedVersion.clear();
        this.inFlight = true;
        const myGen = this.gen;
        this.run(myGen).catch(() => {}).finally(() => {
            this.inFlight = false;
            if (this.again && myGen === this.gen) { this.again = false; this.sync(); }
        });
    }

    private async run(myGen: number) {
        const res = this.resources();
        if (!res || !res.node) return;
        const api = this.api();
        try {
            const now: { [plural: string]: Set<string> } = {
                senders: new Set(res.senders.map((x) => x.id)), flows: new Set(res.flows.map((x) => x.id)),
                sources: new Set(res.sources.map((x) => x.id)), devices: new Set(res.devices.map((x) => x.id)),
            };
            for (const plural of ["senders", "flows", "sources", "devices"]) {
                for (const id of Array.from(this.posted[plural])) {
                    if (now[plural].has(id)) continue;
                    await this.remove(api, plural, id);
                    this.posted[plural].delete(id);
                    this.postedVersion.delete(id);
                }
            }
            const post = async (type: string, plural: string | null, data: any) => {
                if (this.postedVersion.get(data.id) === data.version) return;
                if (myGen !== this.gen) throw new Error("stopped");
                const r = await axios.post(api + "/resource", { type, data }, { timeout: TIMEOUT_MS });
                if (r.status !== 200 && r.status !== 201) throw new Error("Unexpected status " + r.status + " on POST " + type);
                this.postedVersion.set(data.id, data.version);
                if (plural) this.posted[plural].add(data.id);
            };
            await post("node", null, res.node);
            this.nodeId = res.node.id;
            for (const d of res.devices) await post("device", "devices", d);
            for (const s of res.sources) await post("source", "sources", s);
            for (const f of res.flows) await post("flow", "flows", f);
            for (const s of res.senders) await post("sender", "senders", s);
            if (myGen === this.gen) this.setStatus({ state: "registered", error: "" });
        } catch (e: any) {
            if (myGen !== this.gen) return;
            this.postedVersion.clear();
            SyncLog.log("warn", "Gateway", this.label + ": registration at " + this.base + " failed: " + GatewayRegistration.describe(e));
            this.setStatus({ state: "error", error: GatewayRegistration.describe(e) });
        }
    }

    private async remove(api: string, plural: string, id: string) {
        try { await axios.delete(api + "/resource/" + plural + "/" + id, { timeout: TIMEOUT_MS }); }
        catch (e: any) { if (e?.response?.status !== 404) throw e; }
    }

    private async heartbeat(myGen: number, resync: boolean) {
        if (!this.nodeId) { this.sync(true); return; }
        try {
            await axios.post(this.api() + "/health/nodes/" + this.nodeId, undefined, { timeout: TIMEOUT_MS });
            if (myGen !== this.gen) return;
            if (this.status.state === "error") { this.sync(true); return; }
            if (resync) this.sync(true);
        } catch (e: any) {
            if (myGen !== this.gen) return;
            if (e?.response?.status === 404) {
                SyncLog.log("warn", "Gateway", this.label + ": the registry at " + this.base + " no longer knows the Node — registering again.");
                this.sync(true);
            } else {
                this.setStatus({ state: "error", error: GatewayRegistration.describe(e) });
            }
        }
    }

    /** Stop the heartbeat and take the Node down at the registry (its
     *  resources go with it; children are DELETEd first for registries that
     *  do not cascade). */
    async stop() {
        if (!this.running) return;
        this.running = false;
        this.gen++;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        const api = this.api();
        try {
            for (const plural of ["senders", "flows", "sources", "devices"]) {
                for (const id of Array.from(this.posted[plural])) await this.remove(api, plural, id);
            }
            if (this.nodeId) await this.remove(api, "nodes", this.nodeId);
        } catch (e: any) {
            SyncLog.log("verbose", "Gateway", this.label + ": clean-up at " + this.base + ": " + GatewayRegistration.describe(e));
        }
        for (const k of Object.keys(this.posted)) this.posted[k].clear();
        this.postedVersion.clear();
        this.nodeId = "";
        this.setStatus({ state: "off", error: "" });
    }
}
