/*
 * NMOS Crosspoint — BCP-008 Status Monitoring (IS-12 / MS-05-02 client)
 *
 * Implements the controller side of AMWA BCP-008-01 (Receiver Status) and
 * BCP-008-02 (Sender Status): for every NMOS device that advertises an
 * IS-12 control endpoint (urn:x-nmos:control:ncp/v1.0) we open the NCP
 * WebSocket, walk the device model from the root block (oid 1, fixed by
 * MS-05-02), and pick out every NcStatusMonitor descendant:
 *
 *   NcStatusMonitor    classId [1,2,2]
 *   NcReceiverMonitor  classId [1,2,2,1]   (BCP-008-01)
 *   NcSenderMonitor    classId [1,2,2,2]   (BCP-008-02)
 *
 * Each monitor's NcObject.touchpoints (property 1p7) names the IS-04
 * sender/receiver it watches; overallStatus (3p1) is the worst-of-all
 * rollup the spec requires the DEVICE to compute — exactly what the UI
 * wants to show, so we never re-derive it ourselves:
 *
 *   0 Inactive · 1 Healthy · 2 PartiallyHealthy · 3 Unhealthy
 *
 * Live updates come via IS-12 subscriptions (PropertyChanged events on the
 * monitor oids) after one initial read at connect time — no periodic
 * polling. Connections reconcile against the registry state: new ncp
 * devices get a connection, vanished devices are torn down and their
 * statuses dropped.
 *
 * The service is read-only on the network (Get + subscribe, never Set).
 */

import * as WebSocket from "ws";
import { SyncLog } from "./syncLog";
import { deviceManagerInfo, DeviceManagerInfo } from "./assetInfo";

export interface MonitorStatus {
    status: number;        // NcOverallStatus 0..3 (see above)
    message: string;       // overallStatusMessage ("" when the device sends none)
    kind: "sender" | "receiver";
    deviceId: string;      // owning NMOS device (for teardown bookkeeping)
    // The four BCP-008 status domains. `s` is the current state (same 0..3
    // scale; link uses AllUp=1 / SomeDown=2 / AllDown=3), `c` the status
    // transition counter (how often it degraded since the last reset — a
    // non-zero counter does NOT mean the CURRENT state is bad). Keys:
    //   link   → linkStatus (4p1, counter 4p3)
    //   path   → connectionStatus (rx) / transmissionStatus (tx)  (4p4, 4p6)
    //   sync   → externalSynchronizationStatus (4p7, 4p9)
    //   payload→ streamStatus (rx) / essenceStatus (tx)  (4p11, 4p13)
    // A key is absent when the device doesn't implement that property.
    domains: { link?: DomainVal, path?: DomainVal, sync?: DomainVal, payload?: DomainVal };
    // The clock the device reports being locked to (synchronizationSourceId,
    // 4p10 on both monitor classes) — a PTP grandmaster id in practice.
    // Empty string when the device reports none or doesn't implement it.
    syncSource?: string;
}

export interface DomainVal { s: number; c: number; m?: string; }

// IS-12 message types
const MT_COMMAND = 0;
const MT_COMMAND_RESPONSE = 1;
const MT_NOTIFICATION = 2;
const MT_SUBSCRIPTION = 3;

// MS-05-02 ids used here
const ROOT_BLOCK_OID = 1;
const METHOD_GET = { level: 1, index: 1 };                 // NcObject.Get(id)
const METHOD_GET_MEMBERS = { level: 2, index: 1 };         // NcBlock.GetMemberDescriptors(recurse)
const PROP_TOUCHPOINTS = { level: 1, index: 7 };           // NcObject.touchpoints (1p6 is userLabel!)
const PROP_BLOCK_MEMBERS = { level: 2, index: 2 };         // NcBlock.members (2p1 is enabled)
const PROP_OVERALL_STATUS = { level: 3, index: 1 };        // NcStatusMonitor.overallStatus
const PROP_OVERALL_STATUS_MESSAGE = { level: 3, index: 2 };// NcStatusMonitor.overallStatusMessage

// NcDeviceManager: who made the device (shown on the Details page).
const PROP_MANUFACTURER  = { level: 3, index: 2 };
const PROP_PRODUCT       = { level: 3, index: 3 };
const PROP_SERIAL_NUMBER = { level: 3, index: 4 };

// The four status domains, identical property layout on NcReceiverMonitor
// and NcSenderMonitor (only the semantics of 4p4/4p11 differ). Verified
// against the AMWA reference mock device (nmos-device-control-mock).
const DOMAIN_PROPS: Array<{ key: "link"|"path"|"sync"|"payload", id: { level: number, index: number }, msgId: { level: number, index: number }, counterId: { level: number, index: number } }> = [
    { key: "link",    id: { level: 4, index: 1 },  msgId: { level: 4, index: 2 },  counterId: { level: 4, index: 3 } },
    { key: "path",    id: { level: 4, index: 4 },  msgId: { level: 4, index: 5 },  counterId: { level: 4, index: 6 } },
    { key: "sync",    id: { level: 4, index: 7 },  msgId: { level: 4, index: 8 },  counterId: { level: 4, index: 9 } },
    { key: "payload", id: { level: 4, index: 11 }, msgId: { level: 4, index: 12 }, counterId: { level: 4, index: 13 } },
];
// The clock the device is actually locked to (NcReceiverMonitor /
// NcSenderMonitor synchronizationSourceId, 4p10 on both). Nullable: null
// means the device reports no external sync source at all.
const PROP_SYNC_SOURCE = { level: 4, index: 10 };

// ResetCountersAndMessages lives at DIFFERENT method ids on the two
// monitor classes (verified against the AMWA mock): the receiver monitor
// has two Get methods before it (4m3), the sender monitor only one (4m2).
const METHOD_RESET_RECEIVER = { level: 4, index: 3 };
const METHOD_RESET_SENDER   = { level: 4, index: 2 };
// Packet counter getters (fetched on demand when the status modal opens —
// they tick continuously, so a subscription-time snapshot would go stale):
//   receiver: 4m1 GetLostPacketCounters, 4m2 GetLatePacketCounters
//   sender:   4m1 GetTransmissionErrorCounters
const COUNTER_METHODS_RECEIVER = [
    { label: "Lost packets", id: { level: 4, index: 1 } },
    { label: "Late packets", id: { level: 4, index: 2 } },
];
const COUNTER_METHODS_SENDER = [
    { label: "Transmission errors", id: { level: 4, index: 1 } },
];

// Floor between two device-model re-discoveries. New senders/receivers show
// up within this window; without it a device that bumps its IS-04 version
// (or its NcBlock.members) frequently caused a continuous re-walk.
const REDISCOVER_MIN_MS = 30000;
const RECONNECT_MIN_MS = 5000;
const RECONNECT_MAX_MS = 60000;
const COMMAND_TIMEOUT_MS = 8000;
// WS keepalive — same policy as the browser and registry sockets. Without
// it a NAT/firewall idle-drop leaves a half-dead connection (and stale
// hearts) undetected until TCP gives up.
const PING_INTERVAL_MS = 15000;
const PONG_TIMEOUT_MS = 30000;

// A PropertyChanged notification on NcBlock.members: a member was added to
// or removed from the block, so its device model changed.
export function isBlockMembersChange(n: any): boolean {
    const pid = n?.eventData?.propertyId;
    return !!pid && pid.level === PROP_BLOCK_MEMBERS.level && pid.index === PROP_BLOCK_MEMBERS.index;
}

function classIdIsStatusMonitor(classId: any): boolean {
    return Array.isArray(classId) && classId.length >= 3
        && classId[0] === 1 && classId[1] === 2 && classId[2] === 2;
}

// NcBlock and subclasses: classId prefix [1,1].
function classIdIsBlock(classId: any): boolean {
    return Array.isArray(classId) && classId.length >= 2
        && classId[0] === 1 && classId[1] === 1;
}

// NcDeviceManager and subclasses: classId prefix [1,3,1].
function classIdIsDeviceManager(classId: any): boolean {
    return Array.isArray(classId) && classId.length >= 3
        && classId[0] === 1 && classId[1] === 3 && classId[2] === 1;
}

// MS-05-02 NcMethodStatus uses HTTP-like codes: 200 Ok, 298/299 deprecation
// warnings (value still valid), 4xx/5xx errors. Some early implementations
// answered 0 for Ok — accept both.
function statusOk(s: any): boolean {
    return s === 0 || (typeof s === "number" && s >= 200 && s < 300);
}

interface MonitorRef {
    oid: number;
    flowId: string;                 // IS-04 sender/receiver UUID from the touchpoint
    kind: "sender" | "receiver";
}

/** One IS-12 connection to one NMOS device. */
class DeviceMonitorConnection {
    private ws: any = null;
    private disposed = false;
    private backoff = RECONNECT_MIN_MS;
    private reconnectTimer: any = null;
    private handleSeq = 1;
    private pending: Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: any }> = new Map();
    private monitors: MonitorRef[] = [];
    private loggedNoMonitors = false;
    private loggedConnecting = false;
    private pingTimer: any = null;
    private lastPong = 0;
    // A device may list its IS-12 endpoint under several hrefs (an address
    // per interface). A connect that never opens moves on to the next one at
    // once; only a full round without success waits for the backoff. A
    // connection that opened keeps its href for the reconnect.
    private idx = 0;
    private roundStart = 0;
    private openedNow = false;
    private workingIdx = -1;
    public readonly key: string;

    constructor(
        public deviceId: string,
        private urls: string[],
        private onStatus: (flowId: string, st: MonitorStatus | null) => void,
        private onAsset: (info: DeviceManagerInfo) => void,
    ) {
        this.key = urls.join(" ");
        this.connect();
    }

    get url(): string { return this.urls[this.idx]; }

    dispose() {
        this.disposed = true;
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        if (this.rediscoverTimer) { clearTimeout(this.rediscoverTimer); this.rediscoverTimer = null; }
        this.stopKeepalive();
        this.failAllPending(new Error("disposed"));
        try { if (this.ws) this.ws.close(); } catch (e) {}
        this.ws = null;
        // Drop every status this connection contributed.
        for (const m of this.monitors) { this.onStatus(m.flowId, null); }
        this.monitors = [];
    }

    private connect() {
        if (this.disposed) return;
        try {
            if (!this.loggedConnecting) {
                this.loggedConnecting = true;
                SyncLog.log("info", "BCP-008", "IS-12 control endpoint found — connecting to " + this.url);
            }
            const ws: any = new WebSocket(this.url, { handshakeTimeout: 5000 });
            this.ws = ws;
            this.openedNow = false;
            ws.on("open", () => {
                this.openedNow = true;
                this.assetRead = false;
                if (this.workingIdx !== this.idx && (this.workingIdx >= 0 || this.idx !== 0)) {
                    const skipped = this.urls.filter((u, i) => i !== this.idx).join(", ");
                    SyncLog.log("info", "BCP-008", "Connected to " + this.url + " (" + skipped + " not reachable).");
                }
                this.workingIdx = this.idx;
                this.roundStart = this.idx;
                this.backoff = RECONNECT_MIN_MS;
                this.startKeepalive(ws);
                SyncLog.log("verbose", "BCP-008", "Connected to " + this.url + " — discovering device model.");
                this.discover().catch((e: any) => {
                    SyncLog.log("verbose", "BCP-008", "Discovery failed on " + this.url + ": " + (e?.message || e));
                    try { ws.close(); } catch (err) {}
                });
            });
            ws.on("message", (data: any) => { this.onMessage(data); });
            ws.on("error", () => { /* close follows */ });
            ws.on("close", () => { this.onClosed(); });
        } catch (e: any) {
            this.onClosed();
        }
    }

    // RFC 6455 ping/pong: terminate on pong timeout so the reconnect path
    // fires instead of trusting a dead TCP session.
    private startKeepalive(ws: any) {
        this.stopKeepalive();
        this.lastPong = Date.now();
        try { ws.on("pong", () => { this.lastPong = Date.now(); }); } catch (e) {}
        this.pingTimer = setInterval(() => {
            if (Date.now() - this.lastPong > PONG_TIMEOUT_MS) {
                SyncLog.log("verbose", "BCP-008", "Pong timeout on " + this.url + " — terminating for reconnect.");
                try { ws.terminate(); } catch (e) {}
                return;
            }
            try { ws.ping(); } catch (e) {}
        }, PING_INTERVAL_MS);
    }
    private stopKeepalive() {
        if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    }

    private onClosed() {
        if (this.disposed) return;
        this.stopKeepalive();
        if (this.rediscoverTimer) { clearTimeout(this.rediscoverTimer); this.rediscoverTimer = null; }
        this.failAllPending(new Error("connection closed"));
        this.ws = null;
        // Statuses are stale once the control connection is gone — drop them
        // rather than showing outdated health.
        for (const m of this.monitors) { this.onStatus(m.flowId, null); }
        this.monitors = [];
        let delay = this.backoff;
        let slower = true;
        if (!this.openedNow && this.urls.length > 1) {
            this.idx = (this.idx + 1) % this.urls.length;
            // Next href of this round at once; back at the start, wait.
            if (this.idx !== this.roundStart) { delay = 0; slower = false; }
        }
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
        if (slower) this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    }

    private failAllPending(err: Error) {
        for (const p of this.pending.values()) {
            clearTimeout(p.timer);
            try { p.reject(err); } catch (e) {}
        }
        this.pending.clear();
    }

    // ----- IS-12 plumbing -----

    private send(obj: any) {
        try { this.ws?.send(JSON.stringify(obj)); } catch (e) {}
    }

    /** Send one command and await its response result. */
    private command(oid: number, methodId: { level: number, index: number }, args: any): Promise<any> {
        return new Promise((resolve, reject) => {
            if (!this.ws || this.ws.readyState !== 1) { reject(new Error("not connected")); return; }
            const handle = this.handleSeq++;
            const timer = setTimeout(() => {
                this.pending.delete(handle);
                reject(new Error("IS-12 command timeout"));
            }, COMMAND_TIMEOUT_MS);
            this.pending.set(handle, { resolve, reject, timer });
            this.send({
                messageType: MT_COMMAND,
                commands: [{ handle, oid, methodId, arguments: args }]
            });
        });
    }

    private getProperty(oid: number, propertyId: { level: number, index: number }): Promise<any> {
        return this.command(oid, METHOD_GET, { id: propertyId }).then((result: any) => {
            if (!result || !statusOk(result.status)) {
                throw new Error("Get failed (status " + result?.status +
                    (result?.errorMessage ? " — " + result.errorMessage : "") + ")");
            }
            return result.value;
        });
    }

    private onMessage(data: any) {
        let msg: any;
        try { msg = JSON.parse("" + data); } catch (e) { return; }
        if (!msg || typeof msg.messageType !== "number") return;

        if (msg.messageType === MT_COMMAND_RESPONSE && Array.isArray(msg.responses)) {
            for (const r of msg.responses) {
                // Some devices echo the handle as a string — normalise.
                const handle = Number(r?.handle);
                const p = this.pending.get(handle);
                if (!p) continue;
                this.pending.delete(handle);
                clearTimeout(p.timer);
                p.resolve(r.result);
            }
            return;
        }

        if (msg.messageType === MT_NOTIFICATION && Array.isArray(msg.notifications)) {
            for (const n of msg.notifications) {
                this.onNotification(n);
            }
            return;
        }

        // messageType 5 = protocol error from the device — surface it, these
        // are gold when debugging vendor quirks.
        if (msg.messageType === 5) {
            SyncLog.log("verbose", "BCP-008", "IS-12 error message from " + this.url + ": " + ("" + data).substring(0, 300));
        }
    }

    private onNotification(n: any) {
        // A members change on a known block means the device model changed:
        // new or removed senders/receivers.
        if (this.knownBlocks.has(n?.oid)) {
            if (isBlockMembersChange(n)) {
                this.scheduleRediscover("block " + n.oid + " members changed");
            }
            return;
        }
        // Only PropertyChanged (eventId 1e1) on our monitor oids is relevant.
        const mon = this.monitors.find(m => m.oid === n?.oid);
        if (!mon || !n?.eventData?.propertyId) return;
        const pid = n.eventData.propertyId;
        if (pid.level === PROP_OVERALL_STATUS.level && pid.index === PROP_OVERALL_STATUS.index) {
            this.publish(mon, { status: Number(n.eventData.value) | 0 });
            return;
        }
        if (pid.level === PROP_OVERALL_STATUS_MESSAGE.level && pid.index === PROP_OVERALL_STATUS_MESSAGE.index) {
            this.publish(mon, { message: "" + (n.eventData.value ?? "") });
            return;
        }
        if (pid.level === PROP_SYNC_SOURCE.level && pid.index === PROP_SYNC_SOURCE.index) {
            const v = n.eventData.value;
            this.publish(mon, { syncSource: (v === null || v === undefined) ? "" : ("" + v) });
            return;
        }
        for (const dp of DOMAIN_PROPS) {
            if (pid.level === dp.id.level && pid.index === dp.id.index) {
                this.publish(mon, { domain: { key: dp.key, s: Number(n.eventData.value) | 0 } });
                return;
            }
            if (pid.level === dp.counterId.level && pid.index === dp.counterId.index) {
                this.publish(mon, { domain: { key: dp.key, c: Number(n.eventData.value) | 0 } });
                return;
            }
            if (pid.level === dp.msgId.level && pid.index === dp.msgId.index) {
                this.publish(mon, { domain: { key: dp.key, m: "" + (n.eventData.value ?? "") } });
                return;
            }
        }
    }

    // Cache the last published values per oid so partial updates (a status
    // change without a new message, a single domain flip) merge instead of
    // clobbering the rest.
    private lastByOid: Map<number, { status: number, message: string, domains: any, syncSource: string }> = new Map();
    private publish(mon: MonitorRef, patch: { status?: number, message?: string, syncSource?: string, domain?: { key: string, s?: number, c?: number, m?: string } }, force = false) {
        const hadPrev = this.lastByOid.has(mon.oid);
        const prev = this.lastByOid.get(mon.oid) || { status: 1, message: "", domains: {}, syncSource: "" };
        const next = {
            status: (patch.status === undefined) ? prev.status : patch.status,
            message: (patch.message === undefined) ? prev.message : patch.message,
            syncSource: (patch.syncSource === undefined) ? prev.syncSource : patch.syncSource,
            domains: { ...prev.domains },
        };
        if (patch.domain) {
            const d = { ...(next.domains[patch.domain.key] || { s: 1, c: 0, m: "" }) };
            if (patch.domain.s !== undefined) d.s = patch.domain.s;
            if (patch.domain.c !== undefined) d.c = patch.domain.c;
            if (patch.domain.m !== undefined) d.m = patch.domain.m;
            next.domains[patch.domain.key] = d;
        }
        // Some devices re-notify EVERY property on a fixed tick (seen in the
        // field: 14 PropertyChanged per monitor per second, all values
        // unchanged). Without this guard each of them produced a log line —
        // megabytes of identical "→ status" spam per hour. `force` is the
        // initial pollAll() read (it pre-seeds lastByOid, so it would always
        // look unchanged); an unseeded first publish passes too.
        if (!force && hadPrev
            && prev.status === next.status && prev.message === next.message
            && prev.syncSource === next.syncSource
            && JSON.stringify(prev.domains) === JSON.stringify(next.domains)) {
            return;
        }
        this.lastByOid.set(mon.oid, next);
        SyncLog.log("verbose", "BCP-008", mon.kind + " " + mon.flowId + " → status " + next.status +
            (next.message ? " (" + next.message + ")" : ""));
        this.onStatus(mon.flowId, {
            status: next.status,
            message: next.message,
            kind: mon.kind,
            deviceId: this.deviceId,
            domains: next.domains,
            syncSource: next.syncSource,
        });
    }

    // ----- discovery + initial read -----

    private async discover(pollOnlyNew = false) {
      this.discovering = true;
      try {
        const membersResult: any = await this.command(ROOT_BLOCK_OID, METHOD_GET_MEMBERS, { recurse: true });
        if (!membersResult || !statusOk(membersResult.status) || !Array.isArray(membersResult.value)) {
            throw new Error("GetMemberDescriptors failed (status " + membersResult?.status +
                (membersResult?.errorMessage ? " — " + membersResult.errorMessage : "") +
                (membersResult && statusOk(membersResult.status) && !Array.isArray(membersResult.value) ? ", value is not an array" : "") + ")");
        }
        // Beside the monitors, not before them: a device that never answers
        // these must not hold up its status.
        this.readDeviceManager(membersResult.value).catch(() => {});
        const monitorDescs = membersResult.value.filter((d: any) => classIdIsStatusMonitor(d?.classId));
        // ALWAYS merge in a manual walk of the nested blocks. Devices that
        // ignore `recurse: true` answer with the direct children only — and
        // may list SOME monitors at root level while others hide inside
        // nested blocks, so walking only "when zero found" missed those
        // (seen on real hardware: 1 of 2 monitors found). Deduped by oid;
        // honest recurse devices just answer a few extra member queries.
        const nested = await this.walkBlocksForMonitors(membersResult.value);
        const seenOid = new Set(monitorDescs.map((d: any) => d.oid));
        for (const d of nested) {
            if (!seenOid.has(d.oid)) { seenOid.add(d.oid); monitorDescs.push(d); }
        }
        if (monitorDescs.length === 0) {
            // Device speaks IS-12 but exposes no NcStatusMonitors — say so
            // ONCE (info), otherwise this case is indistinguishable from
            // "nothing happening" in the logs.
            if (!this.loggedNoMonitors) {
                this.loggedNoMonitors = true;
                SyncLog.log("info", "BCP-008", "Connected to " + this.url + " — no BCP-008 status monitors found (classId 1.2.2.x), root block and nested blocks checked.");
            }
            this.monitors = [];
            return;
        }

        SyncLog.log("verbose", "BCP-008", "Found " + monitorDescs.length + " status monitor(s) on " + this.url + " — resolving touchpoints.");

        const found: MonitorRef[] = [];
        let tpSample = "";
        for (const d of monitorDescs) {
            try {
                const tps: any = await this.getProperty(d.oid, PROP_TOUCHPOINTS);
                if (!tpSample) { try { tpSample = JSON.stringify(tps).substring(0, 300); } catch (e) {} }
                if (!Array.isArray(tps)) continue;
                for (const tp of tps) {
                    const res = tp?.resource;
                    if (!res || typeof res.id !== "string") continue;
                    // Spec says singular ("receiver"/"sender"), but be lenient
                    // with implementations using the IS-04 plural form.
                    const rt = ("" + res.resourceType).replace(/s$/, "");
                    if (rt === "receiver" || rt === "sender") {
                        found.push({ oid: d.oid, flowId: res.id, kind: rt });
                        break;
                    }
                }
            } catch (e: any) {
                SyncLog.log("verbose", "BCP-008", "Touchpoint read failed for oid " + d.oid + " on " + this.url + ": " + (e?.message || e));
            }
        }
        this.monitors = found;
        if (found.length === 0) {
            // Monitors exist but none maps to an IS-04 sender/receiver —
            // without that mapping the matrix has nothing to attach to.
            SyncLog.log("info", "BCP-008", monitorDescs.length + " status monitor(s) on " + this.url +
                " but none exposed a usable IS-04 touchpoint. Sample touchpoints value: " + (tpSample || "(none)"));
            return;
        }

        // Subscribe first, then do ONE initial read — no gap where a change
        // could slip by. From here on the subscription notifications carry
        // every update; no periodic re-poll needed. The blocks (incl. root)
        // are subscribed too: a PropertyChanged on NcBlock.members means the
        // device model changed (new sender/receiver appeared) and triggers a
        // re-discovery — push-driven, no polling.
        this.send({ messageType: MT_SUBSCRIPTION, subscriptions: [...found.map(m => m.oid), ...Array.from(this.knownBlocks)] });
        // Initial discovery reads everything; a re-discovery reads only
        // monitors it has never seen (the known ones are kept current by the
        // subscription).
        const toPoll = pollOnlyNew ? found.filter(m => !this.lastByOid.has(m.oid)) : found;
        await this.pollAll(toPoll);
        SyncLog.log("info", "BCP-008", "Monitoring " + found.length + " sender/receiver monitors via " + this.url
            + (pollOnlyNew ? " (re-discovery, read " + toPoll.length + " new)" : ""));
      } finally {
        this.discovering = false;
      }
    }

    // Manufacturer, product and serial number never change while a device
    // runs: read once per connection, not with every re-discovery. MS-05-02
    // puts the managers into the root block. Each property is optional here:
    // a device that does not answer one still shows the others.
    private assetRead = false;
    private async readDeviceManager(rootMembers: any[]) {
        if (this.assetRead) return;
        const d = rootMembers.find((m: any) => classIdIsDeviceManager(m?.classId) && typeof m.oid === "number");
        if (!d) return;
        this.assetRead = true;                               // reset by the next connection
        const ws = this.ws;
        const get = async (id: { level: number, index: number }) => {
            try { return await this.getProperty(d.oid, id); } catch (e) { return undefined; }
        };
        const info = deviceManagerInfo(await get(PROP_MANUFACTURER), await get(PROP_PRODUCT), await get(PROP_SERIAL_NUMBER));
        if (info && ws === this.ws && !this.disposed) this.onAsset(info);
    }

    // Blocks seen during discovery (root + every walked NcBlock) — the
    // notification handler uses this to spot device-model changes.
    private knownBlocks: Set<number> = new Set([ROOT_BLOCK_OID]);
    private discovering = false;
    private rediscoverTimer: any = null;
    private lastRediscover = 0;

    /** Debounced + rate-limited re-discovery. A model change is rare, but
     *  the triggers are blunt: an IS-04 device version bump means "something
     *  about this device changed" and some devices bump it constantly. Each
     *  re-discovery walks the whole device model, so without a floor between
     *  runs a chatty device turned this into a continuous command stream
     *  (seen in the field: a steady flow of Gets on the device's NMOS port).
     *  New senders/receivers therefore appear within REDISCOVER_MIN_MS. */
    scheduleRediscover(reason: string) {
        if (this.disposed || this.rediscoverTimer) return;
        const since = Date.now() - this.lastRediscover;
        const delay = Math.max(1000, REDISCOVER_MIN_MS - since);
        SyncLog.log("verbose", "BCP-008", "Re-discovering device model on " + this.url + " (" + reason + ") in " + delay + "ms.");
        this.rediscoverTimer = setTimeout(() => {
            this.rediscoverTimer = null;
            this.lastRediscover = Date.now();
            this.rediscover().catch((e: any) => {
                SyncLog.log("verbose", "BCP-008", "Re-discovery failed on " + this.url + ": " + (e?.message || e));
            });
        }, delay);
    }

    private async rediscover() {
        if (this.disposed || this.discovering) return;
        if (!this.ws || this.ws.readyState !== 1) return;   // reconnect re-discovers anyway
        const before = this.monitors.map(m => m.flowId);
        await this.discover(true);
        // Monitors that vanished take their status with them.
        const now = new Set(this.monitors.map(m => m.flowId));
        for (const flowId of before) {
            if (!now.has(flowId)) this.onStatus(flowId, null);
        }
    }

    /** Manual BFS through nested NcBlocks. Runs on EVERY discovery (results
     *  are merged with the recurse answer) and refreshes `knownBlocks` for
     *  the model-change subscription. */
    private async walkBlocksForMonitors(rootMembers: any[]): Promise<any[]> {
        const monitors: any[] = [];
        const seenOids = new Set<number>();
        const monitorOids = new Set<number>();
        const queue: number[] = [];
        this.knownBlocks = new Set([ROOT_BLOCK_OID]);
        for (const d of rootMembers) {
            if (classIdIsBlock(d?.classId) && typeof d.oid === "number") queue.push(d.oid);
        }
        if (queue.length === 0) return monitors;
        SyncLog.log("verbose", "BCP-008", "Walking " + queue.length + " nested block(s) on " + this.url + ".");
        let guard = 0;
        while (queue.length > 0 && guard++ < 200) {
            const oid = queue.shift()!;
            if (seenOids.has(oid)) continue;
            seenOids.add(oid);
            this.knownBlocks.add(oid);
            let members: any[];
            try {
                const res: any = await this.command(oid, METHOD_GET_MEMBERS, { recurse: false });
                if (!res || !statusOk(res.status) || !Array.isArray(res.value)) continue;
                members = res.value;
            } catch (e) { continue; }
            for (const d of members) {
                if (classIdIsStatusMonitor(d?.classId)) {
                    if (typeof d.oid === "number" && !monitorOids.has(d.oid)) {
                        monitorOids.add(d.oid);
                        monitors.push(d);
                    }
                } else if (classIdIsBlock(d?.classId) && typeof d.oid === "number") {
                    queue.push(d.oid);
                }
            }
        }
        return monitors;
    }

    /** @param list monitors to read — defaults to all. A re-discovery passes
     *  only the NEW ones: every already-known monitor keeps its state fresh
     *  through the subscription, so re-reading its 14 properties would be
     *  pure polling traffic (14 Gets × monitor × re-discovery). */
    private async pollAll(list: MonitorRef[] = this.monitors) {
        for (const m of list) {
            try {
                const status = await this.getProperty(m.oid, PROP_OVERALL_STATUS);
                let message = "";
                try { message = "" + ((await this.getProperty(m.oid, PROP_OVERALL_STATUS_MESSAGE)) ?? ""); } catch (e) {}
                // Domain statuses + transition counters — each individually
                // optional (PropertyNotImplemented is fine).
                const domains: any = {};
                for (const dp of DOMAIN_PROPS) {
                    try {
                        const v = await this.getProperty(m.oid, dp.id);
                        if (v === null || v === undefined) continue;
                        let c = 0;
                        try { c = Number(await this.getProperty(m.oid, dp.counterId)) | 0; } catch (e) {}
                        let dm = "";
                        try { dm = "" + ((await this.getProperty(m.oid, dp.msgId)) ?? ""); } catch (e) {}
                        domains[dp.key] = { s: Number(v) | 0, c, m: dm };
                    } catch (e) { /* domain not implemented */ }
                }
                // The clock the device is locked to — optional like the
                // domains, a device that does not implement it just has none.
                let syncSource = "";
                try {
                    const v = await this.getProperty(m.oid, PROP_SYNC_SOURCE);
                    syncSource = (v === null || v === undefined) ? "" : ("" + v);
                } catch (e) { /* not implemented */ }
                this.lastByOid.set(m.oid, { status: Number(status) | 0, message, domains, syncSource });
                // force: this is the initial read — lastByOid was just
                // seeded above, so the unchanged-guard in publish() would
                // otherwise swallow it and the UI never got a status.
                this.publish(m, { status: Number(status) | 0 }, true);
            } catch (e) { /* keep last known */ }
        }
    }

    /** Fetch the packet counters (NcMethodResultCounters) for the monitor
     *  watching the given flow. Returns null when this connection has no
     *  monitor for it; groups whose method the device doesn't implement
     *  are simply omitted. */
    async countersFor(flowId: string): Promise<Array<{ label: string, counters: Array<{ name: string, value: number }> }> | null> {
        const mon = this.monitors.find(m => m.flowId === flowId);
        if (!mon) return null;
        const defs = mon.kind === "receiver" ? COUNTER_METHODS_RECEIVER : COUNTER_METHODS_SENDER;
        const out: Array<{ label: string, counters: Array<{ name: string, value: number }> }> = [];
        for (const d of defs) {
            try {
                const res: any = await this.command(mon.oid, d.id, {});
                if (res && statusOk(res.status) && Array.isArray(res.value)) {
                    out.push({
                        label: d.label,
                        counters: res.value.map((c: any) => ({ name: "" + (c?.name ?? ""), value: Number(c?.value) || 0 })),
                    });
                }
            } catch (e) { /* method not implemented on this device */ }
        }
        return out;
    }

    /** Invoke ResetCountersAndMessages (4m3) on the monitor watching the
     *  given IS-04 flow. Returns false when this connection has no monitor
     *  for it. Counters/messages are re-read afterwards. */
    async resetFor(flowId: string): Promise<boolean> {
        const mon = this.monitors.find(m => m.flowId === flowId);
        if (!mon) return false;
        const resetId = mon.kind === "sender" ? METHOD_RESET_SENDER : METHOD_RESET_RECEIVER;
        const result = await this.command(mon.oid, resetId, {});
        if (!statusOk(result?.status)) {
            throw new Error("ResetCountersAndMessages failed (status " + result?.status +
                (result?.errorMessage ? " — " + result.errorMessage : "") + ")");
        }
        SyncLog.log("info", "BCP-008", "Counters/messages reset for " + mon.kind + " " + flowId);
        await this.pollAll();
        return true;
    }

    /** Reset every monitor of one kind on THIS device. One failing monitor
     *  does not stop the rest — a device that refuses the method is counted
     *  and skipped, so a fleet-wide reset still gets through everywhere else.
     *  The re-read happens once at the end, not per monitor. */
    async resetAllOfKind(kind: "sender" | "receiver" | "all"): Promise<{ ok: number, failed: number }> {
        let ok = 0, failed = 0;
        const list = this.monitors.filter(m => kind === "all" || m.kind === kind);
        for (const mon of list) {
            try {
                const resetId = mon.kind === "sender" ? METHOD_RESET_SENDER : METHOD_RESET_RECEIVER;
                const result = await this.command(mon.oid, resetId, {});
                if (statusOk(result?.status)) { ok++; } else { failed++; }
            } catch (e) { failed++; }
        }
        if (ok > 0) { try { await this.pollAll(); } catch (e) {} }
        return { ok, failed };
    }
}

export class Bcp008Monitor {
    public static instance: Bcp008Monitor;

    private conns: Map<string, DeviceMonitorConnection> = new Map();   // deviceId → connection
    // Last seen IS-04 device version per connection — a bump means the
    // device model changed (new/removed flows) and triggers re-discovery.
    private devVersions: Map<string, string> = new Map();
    private statusByFlow: { [flowId: string]: MonitorStatus } = {};
    // NcDeviceManager by IS-04 device id. Outlives a dropped connection (it
    // is no status), goes with the connection itself.
    private assetByDevice: { [deviceId: string]: DeviceManagerInfo } = {};
    private changeTimer: any = null;
    private enabled = true;
    private lastNmosState: any = null;

    /** Fired (debounced) whenever any status changed — the crosspoint
     *  abstraction hooks this to re-publish its enriched state. */
    public onChange: (() => void) | null = null;

    constructor() {
        Bcp008Monitor.instance = this;
    }

    /** Status for one IS-04 sender/receiver UUID, or null. */
    getStatus(flowId: string): MonitorStatus | null {
        return this.statusByFlow[flowId] || null;
    }

    /** What the device model says about its maker, or null. */
    getAsset(deviceId: string): DeviceManagerInfo | null {
        return this.assetByDevice[deviceId] || null;
    }

    /** Packet counters for one flow's monitor (fetched live). */
    async getPacketCounters(flowId: string): Promise<Array<{ label: string, counters: Array<{ name: string, value: number }> }> | null> {
        for (const conn of Array.from(this.conns.values())) {
            const r = await conn.countersFor(flowId);
            if (r) return r;
        }
        return null;
    }

    /** Reset the transition counters + messages for one flow's monitor. */
    async resetCounters(flowId: string): Promise<boolean> {
        for (const conn of Array.from(this.conns.values())) {
            if (await conn.resetFor(flowId)) return true;
        }
        return false;
    }

    /** Reset the counters of EVERY monitored sender, receiver or both, across
     *  all connected devices — the crosspoint-wide version of the button in
     *  the status modal. Devices that refuse are counted, not thrown on: with
     *  a hundred monitors one stubborn device must not sink the rest. */
    async resetAll(kind: "sender" | "receiver" | "all"): Promise<{ ok: number, failed: number }> {
        let ok = 0, failed = 0;
        for (const conn of Array.from(this.conns.values())) {
            try {
                const r = await conn.resetAllOfKind(kind);
                ok += r.ok; failed += r.failed;
            } catch (e) { failed++; }
        }
        SyncLog.log("info", "BCP-008", "Bulk counter reset (" + kind + "): " + ok + " monitor(s) reset" +
            (failed ? ", " + failed + " refused" : ""));
        return { ok, failed };
    }

    /** Master switch (Setup page). Disabling tears every connection down
     *  and clears all statuses; re-enabling reconnects immediately from the
     *  last known registry state. */
    setEnabled(v: boolean) {
        if (this.enabled === v) return;
        this.enabled = v;
        if (!v) {
            SyncLog.log("info", "BCP-008", "Status monitoring disabled in Setup — closing all control connections.");
            for (const conn of Array.from(this.conns.values())) { conn.dispose(); }
            this.conns.clear();
            this.statusByFlow = {};
            this.assetByDevice = {};
            try { if (this.onChange) this.onChange(); } catch (e) {}
        } else {
            SyncLog.log("info", "BCP-008", "Status monitoring enabled.");
            if (this.lastNmosState) { this.updateFromNmos(this.lastNmosState); }
        }
    }
    isEnabled(): boolean { return this.enabled; }

    /** Reconcile connections against the current registry state. */
    updateFromNmos(state: any) {
        this.lastNmosState = state;
        if (!this.enabled) return;
        const wanted: Map<string, string[]> = new Map();   // deviceId → ncp urls, the device's order
        try {
            const devices = state?.devices || {};
            for (const devId in devices) {
                const controls = devices[devId]?.controls;
                if (!Array.isArray(controls)) continue;
                const urls: string[] = [];
                for (const c of controls) {
                    if (typeof c?.type === "string" && c.type.startsWith("urn:x-nmos:control:ncp/")
                        && typeof c?.href === "string" && c.href.startsWith("ws") && !urls.includes(c.href)) {
                        urls.push(c.href);
                    }
                }
                if (urls.length > 0) wanted.set(devId, urls);
            }
        } catch (e) { return; }

        // Drop connections whose device vanished or whose endpoints changed.
        for (const [devId, conn] of Array.from(this.conns.entries())) {
            const urls = wanted.get(devId);
            if (!urls || urls.join(" ") !== conn.key) {
                conn.dispose();
                this.conns.delete(devId);
                this.devVersions.delete(devId);
                delete this.assetByDevice[devId];
            }
        }
        // Open connections for new devices.
        for (const [devId, urls] of wanted.entries()) {
            if (this.conns.has(devId)) continue;
            this.devVersions.set(devId, "" + (state?.devices?.[devId]?.version || ""));
            this.conns.set(devId, new DeviceMonitorConnection(devId, urls, (flowId, st) => {
                this.applyStatus(flowId, st);
            }, (info) => {
                if (JSON.stringify(this.assetByDevice[devId]) === JSON.stringify(info)) return;
                this.assetByDevice[devId] = info;
                this.scheduleChange();
            }));
        }
        // Second (registry-driven) model-change trigger: a new sender or
        // receiver bumps the IS-04 device version — re-discover then. Some
        // devices never emit the NcBlock.members notification, so relying on
        // IS-12 alone would miss late additions. Still push, never polling.
        for (const [devId, conn] of Array.from(this.conns.entries())) {
            const ver = "" + (state?.devices?.[devId]?.version || "");
            if (ver && this.devVersions.get(devId) !== ver) {
                this.devVersions.set(devId, ver);
                conn.scheduleRediscover("IS-04 device version changed");
            }
        }
    }

    private applyStatus(flowId: string, st: MonitorStatus | null) {
        const prev = this.statusByFlow[flowId];
        if (st === null) {
            if (!prev) return;
            delete this.statusByFlow[flowId];
        } else {
            // Compare EVERYTHING including domains + counters. Devices often
            // notify overallStatus first and the domain/counter properties
            // right after — comparing only status+message dropped those
            // follow-ups and the UI lagged one transition behind.
            if (prev && prev.status === st.status && prev.message === st.message
                && JSON.stringify(prev.domains) === JSON.stringify(st.domains)) return;
            this.statusByFlow[flowId] = st;
        }
        // Short debounce: folds a notification burst (one transition emits
        // up to ~10 property changes) into one crosspoint re-publish without
        // adding noticeable latency.
        this.scheduleChange();
    }

    private scheduleChange() {
        if (this.changeTimer) return;
        this.changeTimer = setTimeout(() => {
            this.changeTimer = null;
            try { if (this.onChange) this.onChange(); } catch (e) {}
        }, 250);
    }
}
