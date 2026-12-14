import { Bandwidth, BandwidthSum, emptySum, addStream, addUnknown, mergeSums, bandwidthOf, enabledLegs, onTheNetwork } from "./bandwidth";
import { SyncObject } from "./SyncServer/syncObject";
import { LoggedError, SyncLog } from "./syncLog";
import { error } from "console";
import { matchConnections, requestCovers } from "./connectionMatch";
import { sortDevices, sortDeviceFlows, viewRanks, placeDevices, numberBlock } from "./deviceOrder";
import { NmosRegistryConnector, LegsOn } from "./nmosConnector";
import { MulticastLeaseManager, RENEW_ADDRESS } from "./multicastLeaseManager";
import { Followed, followKey, alreadyFollowed } from "./senderFollow";
import { DdnsService } from "./ddnsService";
import { Bcp008Monitor } from "./bcp008Monitor";
import { Is07Monitor } from "./is07Monitor";
import { flowCapAttrs, capSignature, acceptedSignatures, capsSummary } from "./receiverCaps";
import { clashingOwners } from "./senderAlias";
import { senderCard, receiverCard, SenderCard } from "./senderCard";
import { assetInfo, AssetInfo } from "./assetInfo";
import { resourceNotes, buildNotesPatch, buildNotesResetPatch, groupTags, ResourceNotes, WantedNotes, GroupTag } from "./annotationNotes";
import { senderActivationAllowed, autoActivateAllowed, SENDER_ACTIVATION_OFF } from "./senderActivation";
import { mediaSections } from "./nmosConnectionPatch";
import { buildChannelMapView, sortChannelMapView, outputSegments, receiverTargets, checkOutputMap, mapAction, WantedChannel, ChannelMapLookup, ChannelMapInput, ChannelMapOutput, ChannelMapSegment, ChannelMapTarget } from "./is08";

import { setTimeout as sleep } from 'node:timers/promises'


const { Worker } = require('worker_threads');

const crypto = require('crypto');


const fs = require("fs");
const md5 = data => crypto.createHash('md5').update(data).digest("hex")

 export class CrosspointAbstraction {
    public static instance: CrosspointAbstraction | null;

    public syncCrosspoint: SyncObject;
    crosspointState: CrosspointState = {devices:[]};

    worker;

    startWorker(){
        SyncLog.info("crosspoint", "Starting Worker thread.");
        this.worker = new Worker(__dirname + '/crosspointUpdateThread.js');
        this.worker.on('message', (message)=>{
            // Hot-path messages (full crosspointState every tick) are posted
            // as plain objects and arrive via the worker's built-in
            // structured clone — no JSON round-trip. Legacy string messages
            // (small command acks) are still parsed for compatibility.
            let data = (typeof message === "string") ? JSON.parse(message) : message;
            this.updateReturn(data);
        });
        this.worker.on('error', (error)=>{
            SyncLog.error("crosspoint", "Error in Worker Thread: "+ error.message, error);
            // TODO crash on remote system "Error in Worker Thread: Cannot read properties of null (reading 'devices')" Analyze
        });

        this.worker.on('exit', (code)=>{
            if(code == 0){
                SyncLog.info("crosspoint", "Worker Thread exit with code: "+ code);
            }else{
                SyncLog.error("crosspoint", "Worker Thread exit with code: "+ code);
                // A fresh worker has an empty mirror — the next post must
                // carry the full nmosState again.
                this.workerNeedsNmosState = true;
                setTimeout(()=>{this.startWorker()},1000);
            }
        });
    }
    settings:any = {};
    constructor(config:any){
        this.settings = config;
        // Seed the virtual-sender list from settings so the very first
        // worker tick already publishes the virtual device.
        try{
            if(Array.isArray(config?.virtualSenders)){
                this.virtualSenders = config.virtualSenders;
            }
        }catch(e){}

        this.startWorker();




        if(CrosspointAbstraction.instance == null){
            CrosspointAbstraction.instance = this;
        }

        // Every log line gets its uuids named from here on.
        SyncLog.idResolver = (id:string) => {
            try{ return this.lookupIdName(id); }catch(e){ return null; }
        };

        // BCP-008 status monitoring (IS-12 client). A status change touches
        // ONLY enrichment-time fields (flow.monitor / device summaries) —
        // the NMOS state and the worker-built shadow are unchanged, so we
        // skip the full worker round-trip and just re-enrich + publish.
        new Bcp008Monitor();
        Bcp008Monitor.instance.onChange = () => { try{ this.republishEnriched(); }catch(e){} };
        try{ Bcp008Monitor.instance.setEnabled(this.settings?.bcp008?.enabled !== false); }catch(e){}

        // IS-07 Event & Tally monitor (Setup: off by default). Its values go
        // out on a SyncObject of their own: a temperature or a tally changes
        // far more often than anything in the crosspoint state, and the
        // crosspoint diff need not be computed for each.
        this.syncEvents = new SyncObject("eventState", { enabled:false, summary:"", level:"", connections:[], notes:[], flows:{} });
        new Is07Monitor();
        Is07Monitor.instance.onChange = () => { try{ this.publishEventState(); }catch(e){} };
        try{ Is07Monitor.instance.setEnabled(this.settings?.eventMonitor?.enabled === true); }catch(e){}

        this.syncCrosspoint = new SyncObject("crosspoint", this.crosspointState);
        this.update();
    }

    nmosState : any = null;
    // Operator-defined virtual senders (id / name / sdp). Pushed into the
    // worker thread alongside the NMOS state so the worker can build the
    // synthetic "Virtual Device" entry.
    virtualSenders:any[] = [];
    public setVirtualSenders(list:any[]){
        this.virtualSenders = Array.isArray(list) ? list : [];
        this.update();
    }

    // Notified when the virtual-sender LIST changed via an alias rename
    // (so server.ts can refresh setupConfigSync and the Setup page name
    // updates without the operator having to reload).
    public onVirtualSendersChange:(()=>void)|null = null;

    getFlowInfo(flowId:string){
        try{
            let manifest:any = null;
            if(flowId.startsWith("nmos_")){
                let id = flowId.slice(5);
                manifest = this.nmosState.sendersManifestDetail[id];
            }
            for(let dev of this.crosspointState.devices){
                for(let type of Object.keys(dev.senders)){
                    for( let flow of dev.senders[type]){
                        if(flow.id == flowId){
                            return {
                                flow: flow,
                                manifest: manifest
                            };
                        }
                    }
                }
            }
        }catch(e){}
        return null;
    }


    enableFlow(id:string, disable=false){
        return new Promise((resolve, reject) => {
            if(!senderActivationAllowed(this.settings)){
                reject({ message: SENDER_ACTIVATION_OFF });
                return;
            }
            // Answered once the device has, with how it went (ActivationResult).
            if(typeof id !== "string" || !id.startsWith("nmos_")){ reject({ message: "Unknown sender." }); return; }
            NmosRegistryConnector.instance.enableFlow(id.slice(5), disable).then(resolve, reject);
        });
    }

    enableReceiver(id:string, disable=false){
        return new Promise((resolve, reject) => {
            if(typeof id !== "string" || !id.startsWith("nmos_")){ reject({ message: "Unknown receiver." }); return; }
            NmosRegistryConnector.instance.enableReceiver(id.slice(5), disable).then(resolve, reject);
        });
    }

    setMulticast(id:string, data:any){
        return new Promise((resolve, reject) => {
            if(id.startsWith("nmos_")){
                let nmosId = id.slice(5);

                // 0.0.0.0 in any leg: a new pair from the pool for the whole
                // sender; what the other legs say in the same request is not
                // used, the pair sets both.
                if(Array.isArray(data?.legs) && data.legs.some((l:any) => typeof l?.multicast === "string" && l.multicast.trim() === RENEW_ADDRESS)){
                    const why = NmosRegistryConnector.instance.renewSenderLease(nmosId);
                    if(why){ reject({ message: why }); }else{ resolve({ message: 200, data: {} }); }
                    return;
                }

                // 1) Update the Lease Manager first so it knows about the
                //    manual override (or about an explicit "clear → reset").
                // 2) Then rewrite each leg's multicast field to the effective
                //    address so the actual PATCH always carries a destination.
                try{
                    // Only touch the Multicast Lease Manager when DHCP is ON.
                    // With DHCP off the user's typed IP must pass straight
                    // through to the device — substituting a reserved pool
                    // address would be a silent rewrite the user never asked
                    // for. Stale leases from a previous on-period stay in
                    // memory for inspection but no longer influence PATCHes.
                    if(MulticastLeaseManager.instance && MulticastLeaseManager.instance.isEnabled() && Array.isArray(data?.legs)){
                        let mgr = MulticastLeaseManager.instance;
                        data.legs.forEach((l:any) => {
                            if(typeof l.index !== "number") return;
                            const hasIpField = (typeof l.multicast === "string");
                            const rawIp = hasIpField ? l.multicast.trim() : undefined;
                            const port = (typeof l.port === "number" && l.port > 0) ? l.port : undefined;

                            // Update lease: pass undefined when caller didn't
                            // touch the IP, empty string for an explicit clear,
                            // or the typed IP for a new override.
                            mgr.recordManualEdit(nmosId, l.index, rawIp, port);

                            // Substitute leg.multicast with the now-effective IP
                            // so setFlowMulticast always has something to patch.
                            const eff = mgr.getEffectiveIp(nmosId, l.index);
                            if(eff){
                                l.multicast = eff;
                            }
                        });
                    }
                }catch(e){}

                NmosRegistryConnector.instance.setFlowMulticast(nmosId,data);
            }
            resolve({});
        });
    }

    
    /**
     * Drag & drop on the Crosspoint page: moves devices (`ids`) or a whole
     * node (`nodeId`) in front of a device or node (`beforeId`,
     * `beforeNodeId`), behind one (`afterId`, `afterNodeId`), or to the end,
     * by giving them, and as few others as possible, new sorting numbers.
     * The order is the one every page shows.
     */
    private placeDevicesRequest(data:any): string {
        const devs:any[] = Array.isArray(this.crosspointState?.devices) ? this.crosspointState.devices : [];
        let block:string[] = [];
        if(typeof data.nodeId === "string" && data.nodeId){
            block = devs.filter((d:any) => d.nodeId === data.nodeId).map((d:any) => d.id);
        }else if(Array.isArray(data.ids)){
            block = data.ids.filter((id:any) => typeof id === "string");
        }
        // The target: in front of a device or a node, or behind one (then in
        // front of whatever follows it once the block is taken out).
        const rest = devs.filter((d:any) => !block.includes(d.id));
        let before:string|null = null;
        if(typeof data.beforeNodeId === "string" && data.beforeNodeId){
            const first = rest.find((d:any) => d.nodeId === data.beforeNodeId);
            if(!first){ return "unknown node"; }
            before = first.id;
        }else if(typeof data.beforeId === "string" && data.beforeId){
            before = data.beforeId;
        }else if((typeof data.afterNodeId === "string" && data.afterNodeId) || (typeof data.afterId === "string" && data.afterId)){
            let last = -1;
            rest.forEach((d:any, i:number) => {
                if(data.afterNodeId ? d.nodeId === data.afterNodeId : d.id === data.afterId){ last = i; }
            });
            if(last < 0){ return "unknown target"; }
            before = rest[last + 1] ? rest[last + 1].id : null;
        }
        const changes = placeDevices(devs.map((d:any) => ({ id: d.id, num: d.num })), block, before);
        if(!changes){ return "nothing to move"; }
        if(Object.keys(changes).length > 0){
            this.worker.postMessage(JSON.stringify({ crosspointChanges: { action: "setdevicenums", nums: changes } }));
            SyncLog.log("info", "Crosspoint", "Moved " + block.length + " device" + (block.length === 1 ? "" : "s") +
                " (" + Object.keys(changes).length + " sorting number" + (Object.keys(changes).length === 1 ? "" : "s") + " changed).", { changes });
        }
        return "";
    }

    /**
     * The Sorting field of a node on the Details page: its devices take the
     * number and the following ones, in their order; devices in the way move
     * back (deviceOrder.numberBlock). -1 clears their numbers.
     */
    private numberNodeRequest(data:any): string {
        const devs:any[] = Array.isArray(this.crosspointState?.devices) ? this.crosspointState.devices : [];
        if(typeof data.nodeId !== "string" || !data.nodeId){ return "no node"; }
        const block = devs.filter((d:any) => d.nodeId === data.nodeId).map((d:any) => d.id);
        if(block.length === 0){ return "unknown node"; }
        const changes = numberBlock(devs.map((d:any) => ({ id: d.id, num: d.num })), block, data.num);
        if(!changes){ return "not a number"; }
        if(Object.keys(changes).length > 0){
            this.worker.postMessage(JSON.stringify({ crosspointChanges: { action: "setdevicenums", nums: changes } }));
            SyncLog.log("info", "Crosspoint", "Node " + data.nodeId + (data.num === -1 ? ": sorting numbers cleared" : " numbered from " + data.num) +
                " (" + Object.keys(changes).length + " sorting number" + (Object.keys(changes).length === 1 ? "" : "s") + " changed).", { changes });
        }
        return "";
    }

    crosspointApi(data:any){
        if(data && data.action === "placedevices"){
            const why = this.placeDevicesRequest(data);
            return why ? Promise.reject({ status: 400, message: "Cannot move: " + why }) : Promise.resolve({});
        }
        if(data && data.action === "numbernode"){
            const why = this.numberNodeRequest(data);
            return why ? Promise.reject({ status: 400, message: "Cannot number the node: " + why }) : Promise.resolve({});
        }
        return new Promise((resolve, reject) => {
            // Intercept device-delete here so the Multicast Lease Manager can
            // release the freed senders' pairs back into the pool. The worker
            // thread doesn't have direct access to the lease manager singleton,
            // so we do it on the main thread before forwarding the command.
            try{
                if(data && data.action === "delete" && data.devId && !data.flowId){
                    let dev = this.crosspointState.devices.find((d:any) => d.id === data.devId);
                    if(dev){
                        let senderIds:string[] = [];
                        for(let type of Object.keys(dev.senders || {})){
                            (dev.senders[type] || []).forEach((s:any)=>{
                                if(s && s.id){ senderIds.push(s.id.startsWith("nmos_") ? s.id.slice(5) : s.id); }
                            });
                        }
                        if(senderIds.length > 0 && MulticastLeaseManager.instance){
                            MulticastLeaseManager.instance.releaseLeases(senderIds);
                        }

                        // DNS Push: also drop the DNS entry for the node that
                        // backs this device. Only valid for nmos_<deviceId>
                        // groups (grouphint-derived devices don't map 1:1 to a
                        // single node).
                        try{
                            if(DdnsService.instance && typeof dev.id === "string" && dev.id.startsWith("nmos_")){
                                let nmosDevId = dev.id.slice(5);
                                let nmosDev:any = this.nmosState?.devices?.[nmosDevId];
                                if(nmosDev && nmosDev.node_id){
                                    DdnsService.instance.removeNode(nmosDev.node_id).catch(()=>{});
                                }
                            }
                        }catch(e:any){
                            SyncLog.log("warn", "DNS Push", "Could not remove DNS entry on delete: " + e.message);
                        }
                    }
                }

                // Single sender/receiver delete: release its multicast lease
                // (sender only — receivers don't own a lease). The worker
                // thread does the actual removal from the crosspoint shadow.
                if(data && data.action === "delete" && data.devId && data.flowId){
                    try{
                        let dev = this.crosspointState.devices.find((d:any) => d.id === data.devId);
                        if(dev){
                            let isSender = false;
                            for(let type of Object.keys(dev.senders || {})){
                                if((dev.senders[type] || []).find((s:any) => s && s.id === data.flowId)){
                                    isSender = true; break;
                                }
                            }
                            if(isSender && MulticastLeaseManager.instance){
                                let nmosId = (typeof data.flowId === "string" && data.flowId.startsWith("nmos_"))
                                    ? data.flowId.slice(5) : data.flowId;
                                MulticastLeaseManager.instance.releaseLeases([nmosId]);
                            }
                        }
                    }catch(e:any){
                        SyncLog.log("warn", "Multicast Lease", "Could not release lease on sender delete: " + e.message);
                    }
                }
            }catch(e:any){
                SyncLog.log("warn", "Multicast Lease", "Could not release leases on delete: " + e.message);
            }

            // NOTE deliberately NO purge of this.nmosState here. The registry
            // WebSocket only pushes CHANGES — deleting a still-registered
            // device's resources from our in-memory copy makes it invisible
            // until the device next bumps a version (seen in the field: a
            // forgotten receiver-only device stayed hidden until a sender
            // was added). The nmosState mirror belongs to the registry; a
            // Forget only clears the crosspoint shadow.

            this.worker.postMessage(JSON.stringify({
                crosspointChanges:data
            }));
            // TODO feedback.....
            resolve({});
        });
    }


    // Operator-set display names for whole NMOS nodes (the node band /
    // group header in the UI). Kept here — not in the worker — because the
    // node label is an enrichment-time concept. Persisted across restarts.
    private nodeAliases: { [nodeId:string]: string } = (() => {
        try{
            const fs = require("fs");
            let parsed = JSON.parse(fs.readFileSync("./state/nodeAliases.json"));
            if(parsed && typeof parsed === "object" && !Array.isArray(parsed)){ return parsed; }
        }catch(e){}
        return {};
    })();
    private persistNodeAliases(){
        try{
            const fs = require("fs");
            fs.writeFileSync("./state/nodeAliases.json", JSON.stringify(this.nodeAliases, null, 4));
        }catch(e:any){
            SyncLog.log("warn", "Crosspoint", "Could not persist node aliases: " + (e?.message || e));
        }
    }

    // Nodes hidden in the Crosspoint matrix, by node id: the node itself, so
    // a device it gets later is hidden too, and the devices' and flows' own
    // hidden state (state/hidden.json, the worker's) stays as it is.
    private hiddenNodes: { [nodeId:string]: true } = (() => {
        try{
            const fs = require("fs");
            let parsed = JSON.parse(fs.readFileSync("./state/hiddenNodes.json"));
            if(parsed && typeof parsed === "object" && !Array.isArray(parsed)){ return parsed; }
        }catch(e){}
        return {};
    })();
    private toggleHiddenNode(nodeId:string){
        if(this.hiddenNodes[nodeId]){ delete this.hiddenNodes[nodeId]; }
        else{ this.hiddenNodes[nodeId] = true; }
        try{
            const fs = require("fs");
            fs.writeFileSync("./state/hiddenNodes.json", JSON.stringify(this.hiddenNodes, null, 4));
        }catch(e:any){
            SyncLog.log("warn", "Crosspoint", "Could not persist the hidden nodes: " + (e?.message || e));
        }
        this.update();
    }

    changeNodeAlias(nodeId:string, alias:string){
        return new Promise((resolve) => {
            let val = (alias && alias.trim()) ? alias.trim() : "";
            if(val){ this.nodeAliases[nodeId] = val; }
            else{ delete this.nodeAliases[nodeId]; }
            this.persistNodeAliases();
            // Worker round-trip → enrichment re-applies labels with the new
            // alias and the sync object broadcasts the change to every UI.
            this.update();
            // DDNS: re-publish the node under its new display name.
            try{
                if(DdnsService.instance){
                    let node:any = this.nmosState?.nodes?.[nodeId];
                    let ip = "";
                    try{
                        if(node && typeof node.href === "string" && node.href){
                            ip = new URL(node.href).hostname;
                        }
                    }catch(e){}
                    let displayName = val || node?.label || "";
                    if(ip && displayName){
                        DdnsService.instance.scheduleNodePush(nodeId, displayName, ip);
                    }
                }
            }catch(e){}
            resolve({});
        });
    }

    /** The NMOS device behind a crosspoint device id: "nmos_<device id>"
     *  itself, and for a grouphint group ("nmosgrp_<hash>") the one device
     *  all its senders and receivers belong to (a group never spans two
     *  devices, its hash includes the device id). "" when there is none. */
    private nmosDeviceIdOf(id:string): string {
        if(typeof id !== "string") return "";
        if(id.startsWith("nmos_")) return id.substring(5);
        if(id.startsWith("nmosgrp_")){
            const dev = (this.crosspointState?.devices || []).find((d:any) => d && d.id === id);
            return dev ? this.resolveDeviceNodeInfo(dev as CrosspointDevice).nmosDevId : "";
        }
        return "";
    }

    /** IS-08: read a device's Channel Map again (the Details page's
     *  "Re-read"). `id` is the crosspoint device id, "nmos_<device id>" or
     *  a grouphint group's "nmosgrp_<hash>". */
    async readChannelMap(id:string): Promise<any> {
        const conn = NmosRegistryConnector.instance;
        if(!conn) throw new Error("NMOS connection not running.");
        const devId = this.nmosDeviceIdOf(id);
        if(!devId) throw new Error("Not an NMOS device: " + id);
        await conn.readChannelMap(devId);
        return { message: 200 };
    }

    /** IS-08 step 3: switch outputs of a device's Channel Map. `changes`
     *  maps an output id to the whole output, one {input, channel} per
     *  channel (1-based, both null = silent). Each output is checked against
     *  the device's capabilities first (is08.checkOutputMap); only the
     *  channels that change are sent, all outputs in ONE immediate
     *  activation. The map is read again afterwards either way. */
    async takeChannelMap(id:string, changes:{ [outputId:string]: any }): Promise<any> {
        const conn = NmosRegistryConnector.instance;
        if(!conn) throw new Error("NMOS connection not running.");
        const devId = this.nmosDeviceIdOf(id);
        if(!devId) throw new Error("Not an NMOS device: " + id);
        const cm:any = (this.crosspointState?.devices || []).find((d:any) => d && d.id === id)?.channelMap;
        if(!cm || !Array.isArray(cm.outputs)) throw new Error("This device has no Channel Map.");
        const view = { inputs: cm.inputs || [], outputs: cm.outputs };
        const errors:string[] = [];
        const action:any = {};
        let changed = 0;
        for(const outputId of Object.keys(changes || {})){
            const wanted = changes[outputId];
            const list:WantedChannel[] = Array.isArray(wanted) ? wanted.map((w:any) => ({
                input: typeof w?.input === "string" ? w.input : null,
                channel: Number.isInteger(w?.channel) ? w.channel : null,
            })) : [];
            const e = checkOutputMap(view, outputId, list);
            if(e.length > 0){ errors.push(...e); continue; }
            const a = mapAction(view, outputId, list);
            if(a){ Object.assign(action, a); changed += Object.keys(a[outputId]).length; }
        }
        if(errors.length > 0) throw new Error(errors.join("\n"));
        if(changed === 0) return { message: 200, data: { changed: 0 } };
        await conn.activateChannelMap(devId, action);
        return { message: 200, data: { changed } };
    }

    /**
     * IS-13: set (label) or reset (null) the label of a node, device, sender
     * or receiver on the device itself. On success the local alias goes: the
     * device's own label is the one to show, and it arrives through IS-04.
     * `id` is a crosspoint id — "node_<node id>", "nmos_<resource id>" or a
     * grouphint group's "nmosgrp_<hash>" (see annotationTarget).
     */
    async annotate(id:string, label:string|null): Promise<any> {
        const conn = NmosRegistryConnector.instance;
        if(!conn) throw new Error("NMOS connection not running.");
        const { kind, nmosId } = this.annotationTarget(conn, id);
        if(!kind || !nmosId) throw new Error("Not an NMOS resource: " + id);
        // A device split into several grouphint cards has one label on the
        // device for all of them; this card's name is "<device> - <group>".
        if(id.startsWith("nmosgrp_") && (this.crosspointState?.devices || []).some((d:any) => d && d.id !== id && this.nmosDeviceIdOf(d.id) === nmosId)){
            throw new Error("This device shows here as several groups (grouphint), and its name on the device covers all of them. Use an alias here instead.");
        }
        await conn.annotateLabel(kind, nmosId, label);
        try{ await this.changeAlias(id, ""); }catch(e){}
        return { message: 200 };
    }

    /** IS-13: what a crosspoint id stands for on the device — a node
     *  ("node_<id>"), a device, sender or receiver ("nmos_<id>"), or the
     *  device of a grouphint group ("nmosgrp_<hash>"). */
    private annotationTarget(conn:NmosRegistryConnector, id:string): { kind:any, nmosId:string } {
        if(id.startsWith("node_")) return { kind: "node", nmosId: id.substring(5) };
        if(id.startsWith("nmos_")){ const nmosId = id.substring(5); return { kind: conn.annotationKindOf(nmosId), nmosId }; }
        if(id.startsWith("nmosgrp_")){ const nmosId = this.nmosDeviceIdOf(id); return { kind: nmosId ? "device" : null, nmosId }; }
        return { kind: null, nmosId: "" };
    }

    /**
     * IS-13: the description and user tags of a resource ON THE DEVICE.
     * `wanted` null resets them. Only what differs from the registry's view
     * is sent (annotationNotes.ts); the new values come back through the
     * registry like every other change.
     */
    async annotateNotes(id:string, wanted:WantedNotes | null): Promise<any> {
        const conn = NmosRegistryConnector.instance;
        if(!conn) throw new Error("NMOS connection not running.");
        const { kind, nmosId } = this.annotationTarget(conn, id);
        if(!kind || !nmosId) throw new Error("Not an NMOS resource: " + id);
        const resource = conn.annotationResource(kind, nmosId);
        if(!resource) throw new Error("The registry does not list this " + kind + " any more.");
        let body:any;
        if(wanted === null){
            body = buildNotesResetPatch(resource);
        }else{
            const built = buildNotesPatch(resource, wanted);
            if(built.error) throw new Error(built.error);
            body = built.patch;
        }
        if(Object.keys(body).length === 0) return { message: 200, data: { changed: false } };
        await conn.annotateResource(kind, nmosId, body, wanted === null ? "reset the description and tags of " : "set the description and tags of ");
        return { message: 200, data: { changed: true } };
    }

    changeAlias(id:string, alias:string){
        // "node_<nodeId>" ids rename the NMOS node's display name (band /
        // group header) instead of a single crosspoint device.
        if(typeof id === "string" && id.startsWith("node_")){
            return this.changeNodeAlias(id.slice(5), alias);
        }
        return new Promise((resolve, reject) => {
            this.worker.postMessage(JSON.stringify({
                changeAlias:{id:id, alias:alias}
            }));

            // If this alias belongs to a virtual sender, also update
            // settings.virtualSenders[].name so the registered IS-04 sender
            // label tracks the operator's rename. Virtual senders show up as
            // nmos_<senderId> just like real ones, so we match by the UUID
            // portion of the id against the persisted senderId.
            if(id && id.startsWith("nmos_") && Array.isArray(this.settings?.virtualSenders)){
                try{
                    let nmosId = id.slice(5);
                    let entry = this.settings.virtualSenders.find((v:any) => v && v.senderId === nmosId);
                    if(entry){
                        let newName = (alias && alias.trim()) ? alias.trim() : "";
                        if(entry.name !== newName){
                            entry.name = newName;
                            this.virtualSenders = this.settings.virtualSenders;
                            this.update();
                            try{
                                const fs = require("fs");
                                fs.writeFileSync("./config/settings.json", JSON.stringify(this.settings, null, 4));
                                SyncLog.log("info", "Settings", "Updated virtualSenders[" + entry.id + "].name from alias change.");
                            }catch(e:any){
                                SyncLog.log("warn", "Settings", "Could not persist virtual sender rename: " + (e?.message || e));
                            }
                            try{ if(this.onVirtualSendersChange){ this.onVirtualSendersChange(); } }catch(e){}
                        }
                    }
                }catch(e){}
            }

            // DNS Push: re-push the affected node so its host_override on the
            // pfSense DNS forwarder picks up the new alias straight away,
            // without waiting for the next NMOS node update. Empty alias
            // falls back to the node label.
            try{
                if(DdnsService.instance){
                    let targets = this.resolveDnsNodesForCrosspointId(id);
                    for(let t of targets){
                        let displayName = (alias && alias.trim()) ? alias.trim() : (t.nodeLabel || "");
                        if(t.nodeIp && displayName){
                            DdnsService.instance.scheduleNodePush(t.nodeId, displayName, t.nodeIp);
                        }
                    }
                }
            }catch(e){}

            resolve({});
        });
    }

    /**
     * Map a crosspoint id (device, sender or receiver) to the NMOS node(s)
     * it belongs to, so the DNS Push hook can re-publish the right entries
     * on an alias change.
     *
     *   nmos_<deviceId>      → exactly one node
     *   nmosgrp_<hash>       → the node of any sender belonging to the group
     *   nmos_<senderId>      → the node behind the sender's device
     *   nmos_<receiverId>    → the node behind the receiver's device
     *
     * Returns an empty list when nothing can be resolved (e.g. shadow
     * devices, unknown ids, NMOS state not yet hydrated).
     */
    private resolveDnsNodesForCrosspointId(id:string): { nodeId:string, nodeIp:string, nodeLabel:string }[] {
        let out:{ nodeId:string, nodeIp:string, nodeLabel:string }[] = [];
        try{
            if(!this.nmosState) return out;

            // Helper: turn a deviceId into a {nodeId, nodeIp, nodeLabel} triple.
            const fromDevice = (devId:string) => {
                try{
                    let dev:any = this.nmosState.devices?.[devId];
                    let nodeId = dev?.node_id;
                    if(!nodeId) return null;
                    let node:any = this.nmosState.nodes?.[nodeId];
                    let ip = "";
                    try{
                        if(node && typeof node.href === "string" && node.href){
                            ip = new URL(node.href).hostname;
                        }
                    }catch(e){}
                    return { nodeId, nodeIp: ip, nodeLabel: node?.label || "" };
                }catch(e){ return null; }
            };
            const pushUnique = (t:{nodeId:string, nodeIp:string, nodeLabel:string} | null) => {
                if(!t || !t.nodeId) return;
                if(out.find(x => x.nodeId === t.nodeId)) return;
                out.push(t);
            };

            if(typeof id !== "string") return out;

            // Crosspoint device id
            if(id.startsWith("nmos_")){
                let raw = id.slice(5);
                // Could be a device id directly...
                if(this.nmosState.devices?.[raw]){
                    pushUnique(fromDevice(raw));
                }
                // ...or a sender / receiver id whose device we look up.
                else if(this.nmosState.senders?.[raw]){
                    pushUnique(fromDevice(this.nmosState.senders[raw].device_id));
                }
                else if(this.nmosState.receivers?.[raw]){
                    pushUnique(fromDevice(this.nmosState.receivers[raw].device_id));
                }
                return out;
            }

            // Grouphint group — look at one of its senders to find the device.
            if(id.startsWith("nmosgrp_")){
                let xpDev = this.crosspointState.devices.find((d:any) => d.id === id);
                if(!xpDev) return out;
                for(let type of Object.keys(xpDev.senders || {})){
                    for(let s of (xpDev.senders[type] || [])){
                        if(!s || typeof s.id !== "string") continue;
                        if(!s.id.startsWith("nmos_")) continue;
                        let senderId = s.id.slice(5);
                        let sender:any = this.nmosState.senders?.[senderId];
                        if(sender?.device_id){
                            pushUnique(fromDevice(sender.device_id));
                            // All senders in a grouphint group share one
                            // device → one node, so we're done.
                            return out;
                        }
                    }
                }
            }
        }catch(e){}
        return out;
    }

    /** A flow or device of the matrix, or a whole node ("node_<nodeId>"). */
    toggleHidden(id:string){
        return new Promise((resolve, reject) => {
            if(typeof id === "string" && id.startsWith("node_")){
                this.toggleHiddenNode(id.substring(5));
                resolve({});
                return;
            }
            this.worker.postMessage(JSON.stringify({
                toggleHidden:{id:id}
            }));
            resolve({});
        });
    }

    makeConnection(data:any){
        return new Promise(async(resolve, reject) => {

            let preview = true;
            let prepare = false;
            let list = [];
            if(data.hasOwnProperty("multiple")){
                list = data.multiple;
            }else{
                if(data.hasOwnProperty("source") && data.hasOwnProperty('destination')){
                    list = [{source:data.source+"", destination:data.destination+""}]
                }
            }

            if(data.hasOwnProperty("preview") && data.preview === false){
                preview = false;
            }
            if(data.hasOwnProperty("prepare") && data.prepare === true){
                prepare = true;
                preview = false;
            }


            let connections = [];
            // Receivers asked for by name that no sender of the request can
            // feed (transport family). Never switched; a take reports them.
            let refused = [];


            list.forEach((c)=>{
                let source = c.source+""
                let destination = c.destination+""
                let disconnect = false
                if(source == "" || source =="__disconnect"){
                    // Disconnect
                    disconnect = true
                }

                let srcFlows:any[] = [];
                let dstFlows:any[] = [];

                // Select all source Flows
                let sourceDevice = null;
                let sourceDeviceOnly = false;
                let sourceFlowType = "";
                let sourceFlow = null;
                let sourceParts = source.split(".");
                let srcDev = null
                sourceDevice = sourceParts[0]
                if(sourceParts.length == 2){
                    sourceFlow = sourceParts[1].slice(1);
                    switch(sourceParts[1][0]){
                        case "v":
                            sourceFlowType = "video"
                            break;
                        case "a":
                            sourceFlowType = "audio"
                            break;
                        case "d":
                            sourceFlowType = "data"
                            break;
                        default:
                            sourceFlowType = "unknown"
                    }
                }else{
                    sourceDeviceOnly = true;
                }

                // -1 is "no number", shared by every unnumbered device, so
                // it never selects one.
                for(let dev of this.crosspointState.devices){
                    if(dev.num > 0 && dev.num == sourceDevice){
                        srcDev = dev;
                        for(let type in dev.senders){
                            if(type == sourceFlowType || sourceDeviceOnly){
                                for(let flow of dev.senders[type]){
                                    if(requestCovers(flow, sourceDeviceOnly, sourceFlow)){
                                        srcFlows.push(flow);
                                    }
                                }
                            }
                        }
                    }
                }


                // Select all destination Flows
                let destinationDevice = null;
                let destinationDeviceOnly = false;
                let destinationFlowType = "";
                let destinationFlow = null;
                let destinationParts = destination.split(".");
                let dstDev = null;
                destinationDevice = destinationParts[0]
                if(destinationParts.length == 2){
                    destinationFlow = destinationParts[1].slice(1);
                    switch(destinationParts[1][0]){
                        case "v":
                            destinationFlowType = "video"
                            break;
                        case "a":
                            destinationFlowType = "audio"
                            break;
                        case "d":
                            destinationFlowType = "data"
                            break;
                        default:
                            destinationFlowType = "unknown"
                    }
                }else{
                    destinationDeviceOnly = true;
                }

                for(let dev of this.crosspointState.devices){
                    if(dev.num > 0 && dev.num == destinationDevice){

                        dstDev = dev;
                        for(let type in dev.receivers){
                            if(type == destinationFlowType || destinationDeviceOnly){
                                for(let flow of dev.receivers[type]){
                                    if(requestCovers(flow, destinationDeviceOnly, destinationFlow)){
                                        dstFlows.push(flow);
                                    }
                                }
                            }
                        }
                    }
                }


                //console.log("Sources:", srcFlows)
                //console.log("Destiantions:", dstFlows)
                if((srcFlows.length > 0 || disconnect) && dstFlows.length > 0){
                    // Type, transport family, lowest num -- see matchConnections.
                    let matched = matchConnections(srcFlows, dstFlows, disconnect);
                    matched.connections.forEach((m)=>{
                        connections.push({src:m.src, srcDev:srcDev, dst:m.dst, dstDev:dstDev});
                    });
                    // Reported only for a receiver asked for by name. On a
                    // device-level request the rest of the device is simply
                    // not part of it, as with a missing essence.
                    if(!destinationDeviceOnly){
                        matched.refused.forEach((dst)=>{
                            refused.push({src:null, dst:dst, dstDev:dstDev});
                        });
                    }
                }

            });



            if(preview){
                let connectionPreviews = [];
                connections.forEach((c)=>{
                    connectionPreviews.push({src:(c.src?c.src.id:null),dst:c.dst.id, status:"preview"});
                });
                resolve({connections:connectionPreviews});
            }else if(prepare){
                let connectionPreviews = [];
                connections.forEach((c)=>{
                    connectionPreviews.push({src:c.src,dst:c.dst,srcDev:(c.src ? c.srcDev : null), dstDev:c.dstDev, status:"prepare"});
                });
                resolve({connections:connectionPreviews});
            }else{
                let connectionPromises = [];
                let disconnectPromises = [];
                let connectionResponses = [];

                // Connects
                connections.forEach((c)=>{
                    if(c.src){
                        connectionPromises.push(this.executeConnection(c.src,c.dst));
                    }
                });
                
                let results = await Promise.allSettled(connectionPromises);
                results.forEach((r)=>{
                    if(r.status == "fulfilled"){
                        connectionResponses.push(r.value);
                    }else{
                        connectionResponses.push(r.reason);
                    }
                })


                // Dsiconnects
                connections.forEach((c)=>{
                    if(!c.src){
                        disconnectPromises.push(this.executeConnection(c.src,c.dst));
                    }
                });
                results = await Promise.allSettled(disconnectPromises);
                results.forEach((r)=>{
                    if(r.status == "fulfilled"){
                        connectionResponses.push(r.value);
                    }else{
                        connectionResponses.push(r.reason);
                    }
                })

                refused.forEach((r)=>{
                    let message = "Transport mismatch: no sender in this request can feed " +
                        (r.dst.capabilities?.transport || "this") + " receiver " + (r.dst.alias || r.dst.name || r.dst.id) + ".";
                    let log = SyncLog.log("warning", "connect_crosspoint", message, {receiver:r.dst.id});
                    connectionResponses.push({src:null, dst:r.dst, status:"failed", detail:{message, log}});
                });

                resolve({connections:connectionResponses});
            }

            // Further TODOs
            // Get Source Info
            // SDP
            // Bitrate
            // Interfaces

            // Transform

            // Check Network
            // Check other ???

            // Send to destiantion (if not preview)
           
            
        });

    }


    executeConnection(src:CrosspointFlow,dst:CrosspointFlow){
        return new Promise(async(resolve, reject) => {
            if(dst){
                let senderInfo:CrosspointConnectionSenderInfo|null = null;
                if(src){
                    SyncLog.log("info", "connect_crosspoint", "Make Connect: Receiver "+ dst.id + "    <   Sender " + src.id)
                    try{
                        if(src.id.startsWith("nmos_")){
                            // Virtual senders also live under nmos_<id> now —
                            // they are registered with the NMOS registry by
                            // NmosNodeRegistration and their manifest_href
                            // points back at our own /x-nmos endpoint, so
                            // connectionGetSenderInfo just works.
                            let nmosId = src.id.slice(5);
                            senderInfo = await NmosRegistryConnector.instance.connectionGetSenderInfo(nmosId);
                        }
                    }catch(e){
                        // The missing `return` here used to let execution
                        // continue with senderInfo === null; the resulting
                        // TypeError inside this async executor was swallowed
                        // and the promise never settled — the UI request ran
                        // into its 60s timeout instead of showing the error.
                        reject({src:src,dst:dst,status:"failed sender info"});
                        return;
                    }
                }else{
                    SyncLog.log("info", "connect_crosspoint", "Make Connect: Receiver "+ dst.id + "    <   Disconnect")
                    senderInfo = {
                        senderId: "disconnect",
                        interfaces:[],
                        manifestFile:"",
                        active:false,
                        error:"",
                        transport:""
                    }
                }

                // If the source sender is currently inactive, activate it
                // on-the-fly, when both Setup switches allow it (Auto-Activate
                // Sender, and activating senders at all). First make sure its
                // multicast isn't already claimed by another active sender on
                // the same leg.
                let autoActivate = autoActivateAllowed(this.settings);
                if(autoActivate && src && src.id.startsWith("nmos_") && senderInfo && senderInfo.active === false){
                    let nmosId = src.id.slice(5);
                    let conflict = NmosRegistryConnector.instance.findMulticastConflict(nmosId);
                    if(conflict){
                        let msg = "Multicast " + conflict.multicast +
                                  " (Leg " + (conflict.leg + 1) + ") is already in use by sender: " +
                                  conflict.label;
                        SyncLog.log("warning", "connect_crosspoint", "Refusing to auto-activate " + src.id + " — " + msg);
                        reject({src:src,dst:dst,status:"failed", detail:{message: msg, log:""}});
                        return;
                    }
                    SyncLog.log("info", "connect_crosspoint", "Auto-activating inactive sender before connect: " + src.id);
                    try{
                        await NmosRegistryConnector.instance.enableFlow(nmosId, false);
                        // The SDP we fetched a moment ago belonged to the
                        // inactive sender — it has only session-level lines
                        // (`v=0`, `o=…`, `s=…`, `c=…`, …) but no `m=` media
                        // section yet, so the receiver would reject the
                        // transport_file with HTTP 400
                        // "Could not parse transport file". The device needs
                        // a moment to (re)publish a real SDP after activation.
                        // Poll the manifest until we see an `m=` line, with a
                        // safety timeout, then continue with the connect.
                        let freshInfo: CrosspointConnectionSenderInfo | null = null;
                        const deadline = Date.now() + 4000;
                        while(Date.now() < deadline){
                            await sleep(300);
                            try{
                                freshInfo = await NmosRegistryConnector.instance.connectionGetSenderInfo(nmosId);
                            }catch(e){ freshInfo = null; }
                            if(senderReady(freshInfo)){
                                break;
                            }
                        }
                        if(senderReady(freshInfo)){
                            senderInfo = freshInfo;
                        }else{
                            SyncLog.log("warning", "connect_crosspoint",
                                "Auto-activated sender " + src.id + (freshInfo && freshInfo.transport == "mxl" ? " but its MXL flow is still unresolved" : " but its SDP still has no media section") + " after 4s -- patching with what we have.");
                            if(freshInfo){ senderInfo = freshInfo; }
                        }
                        // mark the locally-cached senderInfo as active so downstream
                        // code doesn't take another inactive-path.
                        senderInfo.active = true;
                    }catch(e:any){
                        let msg = "Could not auto-activate sender: " + (e && e.message ? e.message : "unknown");
                        reject({src:src,dst:dst,status:"failed", detail:{message: msg, log:""}});
                        return;
                    }
                }else if(autoActivate && src && src.id.startsWith("nmos_") && senderInfo && senderInfo.active === true && senderInfo.transport.startsWith("rtp")){
                    // On already, but a leg with rtp_enabled false sends
                    // nothing: switched on as well, and the receiver gets the
                    // SDP with every leg. When the device does not take it, the
                    // connect goes on with the legs that are on.
                    let nmosId = src.id.slice(5);
                    let on: LegsOn;
                    try{
                        on = await NmosRegistryConnector.instance.switchLegsOn(nmosId);
                    }catch(e:any){
                        // An error thrown here would leave the connect hanging.
                        SyncLog.log("warning", "connect_crosspoint", "Could not check the legs of " + src.id + ": " + (e?.message || e));
                        on = { legs: [], total: 0, result: null, conflict: "", logged: true };
                    }
                    let legNames = on.legs.map((l)=>"Leg " + (l + 1)).join(", ");
                    // Connects to the same sender at once share one result:
                    // the first of them writes it to the log.
                    let first = !on.logged;
                    on.logged = true;
                    if(on.conflict){
                        if(first){ SyncLog.log("warning", "connect_crosspoint", "Not switching on " + legNames + " of " + src.id + " — " + on.conflict); }
                    }else if(on.result && !on.result.ok){
                        if(first){ SyncLog.log("warning", "connect_crosspoint", "Could not switch on " + legNames + " of " + src.id + ": " + on.result.message + " — connecting with the legs that are on."); }
                    }else if(on.result){
                        if(first){ SyncLog.log("info", "connect_crosspoint", "Switched on " + legNames + " (rtp_enabled) of " + src.id + " before connect."); }
                        // Its SDP lists a leg once it sends on it: wait for
                        // one media section per leg, as for an activation.
                        let legCount = on.total;
                        let freshInfo: CrosspointConnectionSenderInfo | null = null;
                        const deadline = Date.now() + 4000;
                        while(Date.now() < deadline){
                            await sleep(300);
                            try{
                                freshInfo = await NmosRegistryConnector.instance.connectionGetSenderInfo(nmosId);
                            }catch(e){ freshInfo = null; }
                            if(freshInfo && !freshInfo.error && mediaSections(freshInfo.manifestFile) >= legCount){
                                break;
                            }
                        }
                        if(freshInfo && !freshInfo.error){
                            if(mediaSections(freshInfo.manifestFile) < legCount){
                                SyncLog.log("warning", "connect_crosspoint", "Switched on " + legNames + " of " + src.id + ", but its SDP lists " + mediaSections(freshInfo.manifestFile) + " of " + legCount + " legs after 4s -- patching with what we have.");
                            }
                            senderInfo = freshInfo;
                        }
                    }
                }



                // A source that is neither nmos_ nor "disconnect" leaves
                // senderInfo unset — settle instead of running into a
                // TypeError that would hang the promise forever.
                if(!senderInfo){
                    reject({src:src,dst:dst,status:"failed", detail:{message:"No sender info available for " + (src ? src.id : "?"), log:""}});
                    return;
                }

                if(dst.id.startsWith("nmos_")){
                    try{
                        let nmosId = dst.id.slice(5);
                        let log = await NmosRegistryConnector.instance.makeConnection(nmosId,senderInfo);
                        if(senderInfo.senderId == "disconnect"){
                            resolve({src:src,dst:dst,status:"ok_dis", detail:{message:"Success",log:""+log}});
                        }else{
                            resolve({src:src,dst:dst,status:"ok", detail:{message:"Success",log:""+log}});
                        }
                    }catch(e){
                        if(e instanceof LoggedError){
                            reject({src:src,dst:dst,status:"failed", detail:{message:e.message, log:e.logId}});
                        }else{
                            reject({src:src,dst:dst,status:"failed", detail:{message:e.message, log:""}});
                        }
                        
                    }
                }
            }else{
                let id = SyncLog.log("warning", "connect_crosspoint", "Connect command without destination.")
                reject({src:src,dst:dst,status:"nc", detail:{message:"Destination missing",log:id}});
            }
        });
    }


    /**
     * Find every receiver currently connected to the given sender and
     * re-execute the connection. Used whenever the sender's multicast
     * (or any other SDP-relevant field) changes — without this, receivers
     * would keep listening to the old destination IP / port.
     *
     * Always runs (no settings gate). Caller is responsible for triggering
     * only when an actual change happened.
     */
    public reconnectReceiversOfSender( senderId:string ){
        // One move per sender at a time, so the second of two triggers sees
        // what the first did.
        const prev = this.following.get(senderId) || Promise.resolve();
        const next = prev.then(() => this.moveReceiversOfSender(senderId)).catch(() => {});
        this.following.set(senderId, next);
        next.then(() => { if(this.following.get(senderId) === next){ this.following.delete(senderId); } });
    }
    private following: Map<string, Promise<void>> = new Map();
    private followed: Map<string, Followed> = new Map();

    private async moveReceiversOfSender( senderId:string ){
        let nmos_senderId = "nmos_"+senderId
        let src:CrosspointFlow = null;
        for(let dev of this.crosspointState.devices){
            for(let type of Object.keys(dev.senders)){
                for( let flow of dev.senders[type]){
                    if(flow.id == nmos_senderId){
                       src = flow;
                       break;
                    }
                }
            }
        }
        if(!src) return;

        let dsts:CrosspointFlow[] = [];
        for(let dev of this.crosspointState.devices){
            for(let type of Object.keys(dev.receivers)){
                for( let flow of dev.receivers[type]){
                    if(flow.connectedFlow == nmos_senderId){ dsts.push(flow); }
                }
            }
        }
        if(dsts.length === 0) return;

        // The same stream a moment ago: the receivers are there already.
        let key = "";
        try{ key = followKey(await NmosRegistryConnector.instance.connectionGetSenderInfo(senderId)); }catch(e){}
        const now = Date.now();
        if(alreadyFollowed(this.followed.get(senderId), key, now)){
            SyncLog.log("verbose", "crosspoint", "Receivers of " + src.id + " follow its stream already; not reconnected again.");
            return;
        }
        if(key){ this.followed.set(senderId, { key, at: now }); }

        for(let dst of dsts){
            this.executeConnection(src,dst).then(()=>{}).catch(()=>{});
            SyncLog.log("info", "crosspoint", "Reconnecting receiver " + dst.id + " because sender " + src.id + " transport params changed.");
        }
    }

    /**
     * Called when the SDP of a sender changed (detected by manifest re-fetch
     * in nmosConnector — covers anything: multicast IP, port, channel count,
     * video format, colorimetry, transfer characteristic, …).
     *
     * Gated by `settings.reconnectReceiversOnSenderChange` (default true).
     * The legacy `settings.reconnectOnSdpChanges` flag is still respected for
     * back-compat: if it's explicitly set to true, reconnects fire even when
     * the new toggle is off.
     */
    reconnectOnChangesFromNmos( senderId:string ){
        let auto   = (this.settings && this.settings.reconnectReceiversOnSenderChange !== false);
        let legacy = !!(this.settings && this.settings.reconnectOnSdpChanges);
        if(!auto && !legacy){
            return;
        }
        this.reconnectReceiversOfSender(senderId);
    }

    updateFromNmos(state:any){
        this.nmosState = state;
        // Reconcile IS-12 monitoring connections against the registry
        // (new ncp devices get a WebSocket, vanished ones are torn down).
        try{ Bcp008Monitor.instance?.updateFromNmos(state); }catch(e){}
        // IS-07 monitor: WebSocket servers and brokers follow the senders.
        try{ Is07Monitor.instance?.updateFromNmos(state); }catch(e){}
        this.update(true);
    }

    /** Set whenever the worker (re)starts: the next post must carry a full
     *  nmosState so the fresh worker has a complete mirror. */
    private workerNeedsNmosState = true;

    /** @param withNmosState true when the registry state itself changed.
     *  Alias / virtual-sender triggers only need the worker to redo its
     *  pass — they used to ship the whole multi-MB registry mirror along
     *  for nothing. */
    update(withNmosState = false){
        // Post the object directly — worker_threads transfers it via V8
        // structured clone, which is both faster than JSON.stringify+parse
        // and avoids materialising a multi-megabyte intermediate string on
        // every tick (the nmosState of a large registry easily exceeds
        // several MB; this used to run up to 10×/second).
        const msg:any = { virtualSenders: this.virtualSenders };
        if(withNmosState || this.workerNeedsNmosState){
            // Only the collections the worker actually reads. `nodes` and
            // `channelmapping` are never touched over there and were pure
            // structured-clone ballast on every tick.
            const s:any = this.nmosState;
            msg.nmosState = s ? {
                devices: s.devices,
                sources: s.sources,
                senders: s.senders,
                receivers: s.receivers,
                flows: s.flows,
                senderActiveData: s.senderActiveData,
                receiverActiveData: s.receiverActiveData,
                sendersManifestDetail: s.sendersManifestDetail,
            } : s;
            this.workerNeedsNmosState = false;
        }
        this.worker.postMessage(msg)
    }

    /** Re-run enrichment on the CURRENT crosspoint state and publish the
     *  diff — no worker round-trip. Used for changes that only affect
     *  enrichment-time data (BCP-008 monitor statuses): the worker's shadow
     *  depends solely on nmosState, which is untouched by those. */
    /** A setting the crosspoint state carries has changed. */
    public settingsChanged(){ try{ this.republishEnriched(); }catch(e){} }

    private republishEnriched(){
        if(!this.crosspointState || !Array.isArray((this.crosspointState as any).devices)) return;
        try{
            this.enrichCrosspointState();
            this.syncCrosspoint.setState(this.crosspointState);
        }catch(e){}
        try{ this.publishEventState(); }catch(e){}
    }

    syncEvents: SyncObject;

    /** Switches the IS-07 monitor on or off (Setup). */
    setEventMonitor(enabled:boolean){
        try{ Is07Monitor.instance?.setEnabled(enabled); }catch(e){}
        try{ this.publishEventState(); }catch(e){}
    }

    /** "WS 10.0.0.5:8870" or "MQTT 10.0.0.9:1883" for an IS-07 sender, from
     *  its IS-05 /active; null before /active was read. */
    private buildIs07Endpoint(nmosId:string): { tag:string, host:string, tip:string } | null {
        if(!nmosId) return null;
        try{
            const sender = this.nmosState?.senders?.[nmosId];
            const tp = this.nmosState?.senderActiveData?.[nmosId]?.transport_params?.[0];
            if(!sender || !tp) return null;
            const named = (v:any) => v !== undefined && v !== null && v !== "" && v !== "auto";
            const flow = this.nmosState?.flows?.[sender.flow_id];
            const source = named(tp.ext_is_07_source_id) ? tp.ext_is_07_source_id : (flow?.source_id || "");
            if(String(sender.transport).endsWith(":websocket")){
                if(!named(tp.connection_uri)) return null;
                let host = "" + tp.connection_uri;
                try{ host = new URL(host).host; }catch(e){}
                return { tag:"WS", host, tip: "IS-07 over WebSocket\n" + tp.connection_uri + (source ? "\nSource " + source : "") + (tp.connection_authorization === true ? "\nNeeds authorization (IS-10)" : "") };
            }
            if(!named(tp.destination_host)) return null;
            const h = "" + tp.destination_host;
            const host = (h.includes(":") && !h.startsWith("[") ? "[" + h + "]" : h) + (named(tp.destination_port) ? ":" + tp.destination_port : "");
            return { tag:"MQTT", host, tip: "IS-07 over MQTT\n" + (tp.broker_protocol === "secure-mqtt" ? "mqtts://" : "mqtt://") + host
                + (named(tp.broker_topic) ? "\nTopic " + tp.broker_topic : "")
                + (named(tp.connection_status_broker_topic) ? "\nStatus topic " + tp.connection_status_broker_topic : "") };
        }catch(e){ return null; }
    }

    /**
     * The IS-07 monitor's state for the UI: per flow the value to show
     * (receivers show their sender's), and for the Setup page a summary, one
     * row per connection and the senders not read. Everything is worded here;
     * the pages only render it (and the time of `since` in local time).
     */
    publishEventState(){
        const mon = Is07Monitor.instance;
        const enabled = !!(mon && mon.isEnabled());
        const out:any = { enabled, summary:"", level:"", connections:[], notes:[], flows:{} };
        if(enabled && mon){
            const devices:any[] = (this.crosspointState as any)?.devices || [];
            const aliasOf:{ [id:string]:string } = {};
            const entryOf:{ [id:string]:any } = {};
            for(const dev of devices){
                for(const type of Object.keys(dev.senders || {})){
                    for(const s of (dev.senders as any)[type] || []){
                        if(!s || typeof s.id !== "string" || !s.id.startsWith("nmos_")) continue;
                        aliasOf[s.id] = s.alias || s.name || "";
                        const nmosId = s.id.substring(5);
                        const flowType = this.nmosState?.flows?.[this.nmosState?.senders?.[nmosId]?.flow_id]?.event_type || "";
                        const v = mon.senderValue(nmosId, flowType);
                        if(!v) continue;
                        const e = {
                            text: v.display.text,
                            kind: v.display.kind,
                            stale: v.stale,
                            since: v.since,
                            tip: (s.alias || s.name || "") + " · " + (v.eventType || "event") + "\n" + v.display.detail + "\n" + v.via
                                + (v.stale ? "\nNot live: " + v.stale : ""),
                        };
                        entryOf[s.id] = e;
                        out.flows[s.id] = e;
                    }
                }
            }
            for(const dev of devices){
                for(const type of Object.keys(dev.receivers || {})){
                    for(const r of (dev.receivers as any)[type] || []){
                        if(!r || !r.active || !r.connectedFlow || !entryOf[r.connectedFlow]) continue;
                        const e = entryOf[r.connectedFlow];
                        out.flows[r.id] = { ...e, tip: "From " + (aliasOf[r.connectedFlow] || "sender") + "\n" + e.tip.split("\n").slice(1).join("\n") };
                    }
                }
            }
            const c = mon.counts();
            out.summary = c.total === 0 ? "no IS-07 senders" : (c.live + " of " + c.total + (c.total === 1 ? " source" : " sources") + " live");
            out.connections = mon.connections();
            out.level = c.total === 0 ? "" : (out.connections.some((x:any) => x.level === "error") ? "error" : (c.live > 0 ? "success" : "warning"));
            const nr = mon.notRead();
            const name = (nmosId:string) => aliasOf["nmos_" + nmosId] || this.nmosState?.senders?.[nmosId]?.label || nmosId;
            for(const id of nr.off){ out.notes.push({ level:"warning", text: name(id) + ": sender switched off, nothing to read" }); }
            for(const sk of nr.skipped){ out.notes.push({ level:"warning", text: name(sk.senderId) + ": not read, " + sk.reason }); }
        }
        this.syncEvents.setState(out);
    }

    // ---- uuid → "Node - Device - TX Label" for the log -------------------
    // A log line saying only 5555…5555 is unreadable on a system with fifty
    // devices. The map is rebuilt whenever the shadow changes (a few hundred
    // entries, once per tick) so a lookup during logging stays O(1) and can
    // never walk a stale or half-updated state.
    private idNameMap: {[id:string]: string} = {};

    private rebuildIdNameMap(){
        let map: {[id:string]: string} = {};
        try{
            for(let dev of ((this.crosspointState as any)?.devices || [])){
                let devName  = dev.alias || dev.name || "";
                let nodeName = (dev as any).nodeLabel || "";
                let devPath  = nodeName ? (nodeName + " - " + devName) : devName;
                let devUuid  = ("" + (dev.id || "")).replace(/^nmos_/, "");
                if(devUuid && devPath){ map[devUuid] = devPath; }
                let nodeId = "" + ((dev as any).nodeId || "");
                if(nodeId && nodeName && !map[nodeId]){ map[nodeId] = nodeName; }
                for(let kind of ["senders", "receivers"]){
                    let dir = (kind === "senders") ? "TX" : "RX";
                    let groups = (dev as any)[kind] || {};
                    for(let type of Object.keys(groups)){
                        for(let f of (groups[type] || [])){
                            if(!f) continue;
                            let uuid = ("" + (f.id || "")).replace(/^nmos_/, "");
                            if(!uuid) continue;
                            let fName = f.alias || f.name || "";
                            map[uuid] = devPath + " - " + dir + (fName ? " " + fName : "");
                        }
                    }
                }
            }
        }catch(e){}
        this.idNameMap = map;
    }

    /** Name for an NMOS uuid, or null. The crosspoint map first (it carries
     *  the aliases), then the raw registry labels — those also cover flows
     *  and sources, and resources that never made it into the crosspoint. */
    public lookupIdName(id:string): string|null {
        if(!id) return null;
        let hit = this.idNameMap[id];
        if(hit) return hit;
        try{
            return NmosRegistryConnector.instance?.resourceName(id) || null;
        }catch(e){}
        return null;
    }

    updateReturn(data:any){
        if(data.hasOwnProperty("crosspointState")){
            this.crosspointState = data.crosspointState;
            this.enrichCrosspointState();
            this.rebuildIdNameMap();
            this.syncCrosspoint.setState(this.crosspointState);
            // Receivers may have changed sender: their values follow.
            try{ this.publishEventState(); }catch(e){}
            try{ if(this.onStateUpdated){ this.onStateUpdated(); } }catch(e){}
        }

        if(data.hasOwnProperty("log")){
            SyncLog.log(data.log.severity, data.log.topic, data.log.text, data.log.raw);
        }

        if(data.hasOwnProperty("nmosSetMulticast")){
            NmosRegistryConnector.instance.setFlowMulticast(data.nmosSetMulticast.nmosId,data.nmosSetMulticast.multicast);
        }
    }


    // Notified each time the enriched crosspoint state is republished. Used
    // by server.ts to refresh derived snapshots (multicast lease inventory)
    // whose live status depends on the current crosspoint / NMOS view.
    public onStateUpdated:(()=>void)|null = null;


    // ------------------------------------------------------------------
    // Enrichment: everything below was previously computed in the browser
    // (details.svelte / setup.svelte / App.svelte). Moving it here keeps
    // the rendering side dumb and avoids duplicating NMOS-parsing logic
    // across UI files.
    // ------------------------------------------------------------------

    private static MEDIA_TYPE_CODEC: { [mt:string]: string } = {
        "video/raw":      "RAW",
        "video/jxsv":     "JPEG-XS Video",
        "video/colibri":  "Colibri Video",
        "audio/L16":      "16 Bit LPCM",
        "audio/L24":      "24 Bit LPCM",
        // L32 carries 24-bit LPCM samples padded into a 32-bit container.
        "audio/L32":      "24 Bit LPCM",
        "audio/AM824":    "ST2110-31 AES3",
        "video/smpte291": "ANC"
    };

    private mediaTypesToCodec(types:string[]): string {
        if(!Array.isArray(types) || types.length === 0) return "";
        let out:string[] = [];
        for(let t of types){
            let pretty = CrosspointAbstraction.MEDIA_TYPE_CODEC[t] || t;
            if(pretty && !out.includes(pretty)) out.push(pretty);
        }
        return out.join(", ");
    }

    private buildCodecFromManifest(nmosSenderId:string): string {
        if(!nmosSenderId || !this.nmosState) return "";
        try{
            let manifest:any = this.nmosState.sendersManifestDetail?.[nmosSenderId];
            if(!manifest || !Array.isArray(manifest.media) || manifest.media.length === 0) return "";
            let labels:string[] = [];
            for(let m of manifest.media){
                if(!m || !Array.isArray(m.rtp) || m.rtp.length === 0) continue;
                let codec = ("" + (m.rtp[0].codec || "")).toUpperCase();
                let pretty = codec;
                switch(codec){
                    case "L16":      pretty = "16 Bit LPCM"; break;
                    case "L24":      pretty = "24 Bit LPCM"; break;
                    case "L32":      pretty = "24 Bit LPCM"; break;
                    case "AM824":    pretty = "ST2110-31 AES3"; break;
                    case "RAW":      pretty = "RAW"; break;
                    case "JXSV":     pretty = "JPEG-XS Video"; break;
                    case "SMPTE291": pretty = "ANC"; break;
                    case "VC2":      pretty = "VC-2"; break;
                    default:
                        if(!codec) pretty = "";
                }
                if(pretty && !labels.includes(pretty)) labels.push(pretty);
            }
            return labels.join(", ");
        }catch(e){}
        return "";
    }

    // IS-05 /active is authoritative for what a sender is currently
    // transmitting. The SDP may lag (or 404 for inactive senders) so we
    // only fall back to it when no transport_params exist.
    /** mxl_domain_id / mxl_flow_id from an MXL sender's IS-05 /active. */
    private buildMxlFromNmos(nmosSenderId:string): { domainId:string, flowId:string } | null {
        try{
            const tp:any = this.nmosState?.senderActiveData?.[nmosSenderId]?.transport_params?.[0];
            if(!tp) return null;
            const str = (v:any) => (typeof v === "string" && v !== "auto") ? v : "";
            return { domainId: str(tp.mxl_domain_id), flowId: str(tp.mxl_flow_id) };
        }catch(e){ return null; }
    }

    // ---- BCP-004-01 (the evaluation itself is in receiverCaps.ts) --------
    private flowCapAttrs(nmosSenderId:string): { [cap:string]: any } {
        try{
            const snd:any = this.nmosState?.senders?.[nmosSenderId];
            const flow:any = snd ? this.nmosState?.flows?.[snd.flow_id] : null;
            return flowCapAttrs(flow, flow ? this.nmosState?.sources?.[flow.source_id] : null);
        }catch(e){ return {}; }
    }
    private receiverAcceptedSigs(nmosReceiverId:string, sigs:{ [sig:string]: any }): string[] {
        return acceptedSignatures(this.nmosState?.receivers?.[nmosReceiverId]?.caps, sigs);
    }

    private buildLegsFromNmos(nmosSenderId:string): CrosspointFlowLeg[] {
        let legs:CrosspointFlowLeg[] = [];
        if(!nmosSenderId || !this.nmosState) return legs;

        try{
            let active:any = this.nmosState.senderActiveData?.[nmosSenderId];
            if(active && Array.isArray(active.transport_params) && active.transport_params.length > 0){
                active.transport_params.forEach((tp:any, index:number) => {
                    legs.push({
                        index,
                        dstIp:   tp?.destination_ip   ? ("" + tp.destination_ip)   : "",
                        dstPort: (tp?.destination_port !== undefined && tp?.destination_port !== null) ? tp.destination_port : "",
                        srcIp:   tp?.source_ip        ? ("" + tp.source_ip)        : "",
                        // rtp_enabled false: the leg sends nothing
                        ...(tp?.rtp_enabled === false ? { off: true } : {})
                    });
                });
            }
        }catch(e){}

        if(legs.length === 0){
            try{
                let manifest:any = this.nmosState.sendersManifestDetail?.[nmosSenderId];
                if(manifest && Array.isArray(manifest.media) && manifest.media.length > 0){
                    manifest.media.forEach((media:any, index:number) => {
                        let dstIp = "";
                        let srcIp = "";
                        let port:string|number = "";
                        try{
                            if(media.sourceFilter){
                                dstIp = media.sourceFilter.destAddress || "";
                                srcIp = media.sourceFilter.srcList || "";
                            }
                            if(!dstIp && media.connection?.ip){
                                dstIp = ("" + media.connection.ip).split("/")[0];
                            }
                            if(media.port !== undefined && media.port !== null){ port = media.port; }
                        }catch(e){}
                        legs.push({ index, dstIp, dstPort: port, srcIp });
                    });
                }
            }catch(e){}
        }

        legs.sort((a, b) => a.index - b.index);
        return legs;
    }

    private buildGmidFromNode(nodeId:string): { gmid:string, locked:boolean } {
        if(!nodeId || !this.nmosState) return { gmid:"", locked:false };
        try{
            let node:any = this.nmosState.nodes?.[nodeId];
            if(!node || !Array.isArray(node.clocks)) return { gmid:"", locked:false };
            let firstPtp:any = null;
            for(let clk of node.clocks){
                if(clk && clk.ref_type === "ptp"){
                    if(!firstPtp) firstPtp = clk;
                    if(clk.locked && clk.gmid){
                        return { gmid: ("" + clk.gmid).toUpperCase(), locked: true };
                    }
                }
            }
            if(firstPtp && firstPtp.gmid){
                return { gmid: ("" + firstPtp.gmid).toUpperCase(), locked: !!firstPtp.locked };
            }
        }catch(e){}
        return { gmid:"", locked:false };
    }

    private matchVendorProfile(profile:any, label:string, description:string): boolean {
        let raw:string = (profile && typeof profile.labels === "string") ? profile.labels : "";
        if(!raw) return false;
        let needles = raw.split(",").map(x => x.trim().toLowerCase()).filter(x => x.length > 0);
        if(needles.length === 0) return false;
        let hay = ((label || "") + " " + (description || "")).toLowerCase();
        for(let n of needles){
            if(hay.includes(n)) return true;
        }
        return false;
    }

    private buildDeviceUrl(nodeId:string): string {
        if(!nodeId || !this.nmosState) return "";
        try{
            let node:any = this.nmosState.nodes?.[nodeId];
            if(!node || !node.href) return "";
            let u = new URL("" + node.href);
            let host = u.hostname;

            let vendorProfiles:any[] = Array.isArray(this.settings?.vendorProfiles) ? this.settings.vendorProfiles : [];
            let label:string = node.label || "";
            let description:string = node.description || "";
            for(let profile of vendorProfiles){
                if(this.matchVendorProfile(profile, label, description)){
                    let proto = (profile.protocol === "https") ? "https" : "http";
                    let port = parseInt("" + profile.port);
                    if(isNaN(port) || port <= 0 || port > 65535){
                        port = (proto === "https") ? 443 : 80;
                    }
                    let path = (typeof profile.path === "string" && profile.path) ? profile.path : "/";
                    if(!path.startsWith("/")) path = "/" + path;
                    let portSuffix = ((proto === "http" && port === 80) || (proto === "https" && port === 443))
                        ? "" : (":" + port);
                    return proto + "://" + host + portSuffix + path;
                }
            }
            return u.protocol + "//" + u.host + "/";
        }catch(e){}
        return "";
    }

    // Last-known NMOS node label per crosspoint device id. Survives the
    // device going offline (the live node disappears from nmosState) so the
    // composed display name doesn't change when a device drops out. In-memory
    // only — after a server restart a device that's still offline shows just
    // its device name until it comes online once.
    private nodeLabelCache: { [devId:string]: string } = {};
    // Manufacturer and product of the device and its node (assetInfo.ts), kept
    // while the device is offline.
    private assetCache: { [devId:string]: { device: AssetInfo | null, node: AssetInfo | null, notes: ResourceNotes | null, nodeNotes: ResourceNotes | null, groupTags: GroupTag[] } } = {};
    // Same idea for the node ID: keeps devices grouped under their node on
    // the Details page even while they are offline.
    private nodeIdCache: { [devId:string]: string } = {};

    /**
     * Compose the device's display name and tooltip from its NMOS node label,
     * NMOS device name and the operator alias. Single source of truth for
     * BOTH the Crosspoint matrix and the Details page — neither UI does any
     * label logic of its own.
     *
     * Rules:
     *   - If the operator set a custom alias (alias differs from the NMOS
     *     name), that alias is the WHOLE name — no "<Node> - " prefix. This
     *     matches the operator's intent: they renamed it, show their name.
     *   - Otherwise, if a node label exists and differs from the device
     *     name, show "<Node> - <Device>".
     *   - Otherwise just the device name.
     * Behaviour is identical whether the device is online or offline (the
     * node label is cached across offline transitions, see nodeLabelCache).
     */
    private composeDeviceLabel(nodeLabel:string, name:string, alias:string): { label:string, tooltip:string, short:string } {
        let nl   = (nodeLabel || "").trim();
        let nm   = (name || "").trim();
        let al   = (alias || "").trim();
        let hasUserAlias = !!al && al.toLowerCase() !== nm.toLowerCase();

        // Grouphint groups (BCP-002-01) arrive from the worker named
        // "<NMOS-Device> - <Group>". When that device part just repeats the
        // node label (the common one-device-per-node case), drop it — the
        // node name is already shown by the node band / "<Node> - " prefix,
        // so the entry reads "<Group>" instead of "<Node> - <Node> - <Group>".
        let nmShort = nm;
        if(nl && nm.toLowerCase().startsWith(nl.toLowerCase() + " - ")){
            let rest = nm.substring(nl.length + 3).trim();
            if(rest){ nmShort = rest; }
        }

        // `short` is the device-only name — used by the Details page and the
        // Crosspoint matrix inside a node group, where the node label
        // already sits in the group header.
        if(hasUserAlias){
            // Operator-chosen name wins outright. Tooltip keeps the origin
            // visible for reference.
            let tip = nl ? ("Node: " + nl + " | Device: " + nm) : nm;
            return { label: al, tooltip: tip, short: al };
        }

        let nodeDiffers = !!nl && nl.toLowerCase() !== nmShort.toLowerCase();
        if(nodeDiffers){
            return { label: nl + " - " + nmShort, tooltip: "Node: " + nl + " | Device: " + nm, short: nmShort };
        }
        return { label: nmShort, tooltip: nm, short: nmShort };
    }

    // Find the NMOS node behind a crosspoint device id (handles nmos_<devId>,
    // nmosgrp_<hash> and the virtual_node placeholder).
    private resolveDeviceNodeInfo(dev:CrosspointDevice): { nmosDevId:string, nodeId:string, nodeLabel:string, nmosDevLabel:string } {
        let nmosDevId = "";
        let nodeId = "";
        let nodeLabel = "";
        let nmosDevLabel = "";
        if(!this.nmosState || typeof dev.id !== "string") return { nmosDevId, nodeId, nodeLabel, nmosDevLabel };
        try{
            if(dev.id.startsWith("nmos_")){
                nmosDevId = dev.id.substring(5);
            }else if(dev.id.startsWith("nmosgrp_")){
                let allFlows:any[] = [];
                for(let type of Object.keys(dev.senders || {})) allFlows = allFlows.concat(dev.senders[type] || []);
                for(let type of Object.keys(dev.receivers || {})) allFlows = allFlows.concat(dev.receivers[type] || []);
                for(let f of allFlows){
                    if(typeof f.id !== "string" || !f.id.startsWith("nmos_")) continue;
                    let nid = f.id.substring(5);
                    let s:any = this.nmosState.senders?.[nid];
                    if(s?.device_id){ nmosDevId = s.device_id; break; }
                    let r:any = this.nmosState.receivers?.[nid];
                    if(r?.device_id){ nmosDevId = r.device_id; break; }
                }
            }
            if(nmosDevId && this.nmosState.devices?.[nmosDevId]){
                let nmosDev:any = this.nmosState.devices[nmosDevId];
                nmosDevLabel = nmosDev.label || "";
                nodeId = nmosDev.node_id || "";
                if(nodeId && this.nmosState.nodes?.[nodeId]){
                    nodeLabel = this.nmosState.nodes[nodeId].label || "";
                }
            }
        }catch(e){}
        return { nmosDevId, nodeId, nodeLabel, nmosDevLabel };
    }

    private buildConnectedSenderLabel(connectedFlowId:string): string {
        if(!connectedFlowId || !this.nmosState) return "";
        if(connectedFlowId.startsWith("nmos_")){
            let nmosId = connectedFlowId.substring(5);
            let nmosSender:any = this.nmosState.senders?.[nmosId];
            if(!nmosSender) return "";
            let label = nmosSender.label || nmosId;
            let nmosDev:any = this.nmosState.devices?.[nmosSender.device_id];
            if(nmosDev?.label){
                label = nmosDev.label + " / " + label;
            }
            return label;
        }
        return "";
    }

    // Detected-devices preview used by the Setup page (vendor profile table).
    // Lists every NMOS node with the profile that matched (if any) and the
    // resulting Web-UI URL.
    private buildDetectedDevices(): Array<{ id:string, label:string, match:string, url:string }> {
        let out:Array<{ id:string, label:string, match:string, url:string }> = [];
        try{
            let nodes:any = this.nmosState?.nodes || {};
            let vendorProfiles:any[] = Array.isArray(this.settings?.vendorProfiles) ? this.settings.vendorProfiles : [];
            for(let nodeId in nodes){
                let n:any = nodes[nodeId];
                if(!n) continue;
                let label = n.label || nodeId;
                let description = n.description || "";
                let matchName = "";
                for(let p of vendorProfiles){
                    if(this.matchVendorProfile(p, label, description)){
                        matchName = p.name || p.id;
                        break;
                    }
                }
                let url = this.buildDeviceUrl(nodeId);
                out.push({ id: nodeId, label, match: matchName, url });
            }
            out.sort((a, b) => (a.label || "").localeCompare(b.label || ""));
        }catch(e){}
        return out;
    }

    /**
     * IS-08: the Channel Map of every device that has one, built from the raw
     * /io and /map/active the connector keeps (nmosState.channelmapping), with
     * names resolved as the Details page shows them, aliases included. Sender
     * rows get where their channels come from, receiver rows where theirs go.
     */
    private enrichChannelMaps(){
        const st:any = this.nmosState;
        const maps:any = st?.channelmapping || {};
        const flowsOf = (dev:any, side:string): any[] => Object.values(dev?.[side] || {}).flat() as any[];
        const nmosIdOf = (f:any): string => (f && typeof f.id === "string" && f.id.startsWith("nmos_")) ? f.id.substring(5) : "";

        // Display names of all flows, by NMOS id, and the senders of each source.
        const flowName: { [nmosId:string]: string } = {};
        for(const dev of this.crosspointState.devices){
            for(const f of [...flowsOf(dev, "senders"), ...flowsOf(dev, "receivers")]){
                const id = nmosIdOf(f);
                if(id) flowName[id] = f.alias || f.name || "";
            }
        }
        const sendersOfSource: { [sourceId:string]: Array<{ id:string, name:string }> } = {};
        for(const sid of Object.keys(st?.senders || {})){
            const src = st.flows?.[st.senders[sid]?.flow_id]?.source_id;
            if(src) (sendersOfSource[src] ||= []).push({ id: sid, name: flowName[sid] || st.senders[sid]?.label || sid });
        }
        // One API instance may serve several devices of a node (IS-08 allows it).
        const devicesByHref: { [href:string]: string[] } = {};
        for(const devId of Object.keys(maps)){
            const h = maps[devId]?.href;
            if(h) (devicesByHref[h] ||= []).push(devId);
        }

        for(const dev of this.crosspointState.devices){
            const d = dev as CrosspointDevice;
            const senders = flowsOf(dev, "senders"), receivers = flowsOf(dev, "receivers");
            for(const f of senders) delete f.channelSources;
            for(const f of receivers) delete f.channelTargets;
            // Grouphint groups too: their map is the one of their device.
            const devId = this.nmosDeviceIdOf(dev.id);
            const raw = devId ? maps[devId] : null;
            if(!raw || !st?.devices?.[devId]){ delete d.channelMap; continue; }

            const lookup: ChannelMapLookup = {
                receiverName: (id) => flowName[id] || st.receivers?.[id]?.label,
                sourceSenders: (id) => sendersOfSource[id] || [],
                sourceLabel: (id) => st.sources?.[id]?.label,
                receiverOfSource: (id) => {
                    for(const rid of (st.devices[devId]?.receivers || [])){
                        const sub = st.receivers?.[rid]?.subscription;
                        const src = sub?.sender_id ? st.flows?.[st.senders?.[sub.sender_id]?.flow_id]?.source_id : null;
                        if(src && src === id) return { id: rid, name: flowName[rid] || st.receivers[rid]?.label || rid };
                    }
                    return undefined;
                },
            };
            const view = sortChannelMapView(buildChannelMapView(raw.io, raw.active, lookup));
            const outputs = view.outputs.map((o) => ({ ...o, segments: outputSegments(view, o) }));
            d.channelMap = {
                readAt: raw.readAt || 0,
                error: raw.error || "",
                sharedWith: (devicesByHref[raw.href] || []).filter((x) => x !== devId).map((x) => st.devices?.[x]?.label || x),
                inputs: view.inputs,
                outputs,
            };
            for(const f of senders){
                const o = outputs.find((o) => o.senderIds.includes(nmosIdOf(f)));
                if(o) f.channelSources = o.segments;
            }
            for(const f of receivers){
                const t = receiverTargets(view, nmosIdOf(f));
                if(t.length > 0) f.channelTargets = t;
            }
        }
    }

    private enrichCrosspointState(){
        if(!this.crosspointState || !Array.isArray(this.crosspointState.devices)) return;

        let totals:CrosspointTotals = {
            devices:   { avail: 0, total: 0 },
            senders:   { avail: 0, total: 0 },
            receivers: { avail: 0, total: 0 }
        };

        // Pass 1: device-level NMOS metadata
        // The crosspoint device ids of OUR virtual NMOS node's devices
        // (settings.virtualDevices) — the worker prefixes NMOS device ids
        // with "nmos_", so a match here means "every sender on this device
        // is a virtual sender we registered ourselves".
        let virtualDeviceCpIds = new Set<string>();
        try{
            for(let vd of (this.settings?.virtualDevices || [])){
                if(vd && vd.id) virtualDeviceCpIds.add("nmos_" + vd.id);
            }
        }catch(e){}

        let nodeLabelByDev:    { [devId:string]: string }  = {};
        let isVirtualByDev:    { [devId:string]: boolean } = {};
        // IS-13: the Nodes that offer the Annotation API.
        const annotatableNodes: Set<string> = NmosRegistryConnector.instance?.annotatableNodeIds() || new Set<string>();
        (this.crosspointState as any).annotatableNodes = Array.from(annotatableNodes);
        for(let dev of this.crosspointState.devices){
            let info = this.resolveDeviceNodeInfo(dev);

            // Offline devices have no live NMOS node, so resolveDeviceNodeInfo
            // returns an empty nodeLabel. Cache the last-known node label per
            // device id and reuse it while the device is offline so the
            // displayed name stays "<Node> - <Device>" exactly as it was
            // online (instead of collapsing to just the device name).
            let nodeLabel = info.nodeLabel;
            if(nodeLabel){
                this.nodeLabelCache[dev.id] = nodeLabel;
            }else if(this.nodeLabelCache[dev.id]){
                nodeLabel = this.nodeLabelCache[dev.id];
            }
            nodeLabelByDev[dev.id] = nodeLabel;

            // Node id, cached across offline transitions just like the
            // label, so node grouping on the Details page stays stable.
            let nodeId = info.nodeId;
            if(nodeId){
                this.nodeIdCache[dev.id] = nodeId;
            }else if(this.nodeIdCache[dev.id]){
                nodeId = this.nodeIdCache[dev.id];
            }

            // Operator rename of the whole node: keep the raw registry label
            // around for the rename modal, then let the alias win everywhere.
            let nodeLabelRaw = nodeLabel;
            let nodeAlias = nodeId ? (this.nodeAliases[nodeId] || "") : "";
            if(nodeAlias){ nodeLabel = nodeAlias; }

            isVirtualByDev[dev.id] = virtualDeviceCpIds.has(dev.id);
            let gm = this.buildGmidFromNode(info.nodeId);
            let d = dev as CrosspointDevice;
            d.nodeLabel  = nodeLabel;
            d.nodeLabelRaw = nodeLabelRaw;
            d.nodeAlias  = nodeAlias;
            d.nodeId     = nodeId;
            d.nodeHidden = !!(nodeId && this.hiddenNodes[nodeId]);
            const nmosDev:any = info.nmosDevId ? this.nmosState?.devices?.[info.nmosDevId] : null;
            if(nmosDev){
                const nmosNode:any = this.nmosState.nodes?.[info.nodeId];
                this.assetCache[dev.id] = { device: assetInfo(nmosDev.tags, Bcp008Monitor.instance?.getAsset(info.nmosDevId) || null), node: assetInfo(nmosNode?.tags),
                                            notes: resourceNotes(nmosDev), nodeNotes: resourceNotes(nmosNode), groupTags: groupTags(nmosDev, nmosNode) };
            }
            d.asset     = this.assetCache[dev.id]?.device || null;
            d.nodeAsset = this.assetCache[dev.id]?.node || null;
            // IS-13 description and tags, of the device and of its node.
            d.notes     = this.assetCache[dev.id]?.notes || null;
            d.nodeNotes = this.assetCache[dev.id]?.nodeNotes || null;
            // What the Details page can group this device by (its tags, then its node's).
            d.groupTags = this.assetCache[dev.id]?.groupTags || [];
            d.annotatable = !!nodeId && annotatableNodes.has(nodeId);
            d.gmid       = gm.gmid;
            d.gmidLocked = gm.locked;
            d.deviceUrl  = this.buildDeviceUrl(info.nodeId);
            d.isVirtual  = isVirtualByDev[dev.id];

            // Final display name + tooltip, computed once here so every UI
            // page renders the same string (no per-page label logic).
            let composed = this.composeDeviceLabel(d.nodeLabel, d.name, d.alias);
            d.displayLabel      = composed.label;
            d.displayTooltip    = composed.tooltip;
            d.displayLabelShort = composed.short;
        }

        // The matrix and the Details page list devices in this order. Sorted
        // here because the label it falls back to is only composed above.
        sortDevices(this.crosspointState.devices);
        // Within a device: by type (shown in a fixed order) and the name shown.
        for(const dev of this.crosspointState.devices){ sortDeviceFlows(dev); }
        // The Crosspoint page's "Sort by Name / Type" orders by these.
        const ranks = viewRanks(this.crosspointState.devices);
        for(const dev of this.crosspointState.devices){ (dev as CrosspointDevice).sortRank = ranks[dev.id]; }

        // Pass 2: sender legs + codec, build {flowId → enriched-sender-info}
        // Also collects every ACTIVE sender per (leg index → multicast IP)
        // for duplicate detection. Primary and secondary legs are independent
        // failover paths, so the same group on leg 1 and leg 2 is fine —
        // only two active senders on the SAME leg index clash.
        let activeLegIps: { [legIndex:number]: { [ip:string]: Array<{id:string,label:string,nmosId:string}> } } = {};
        let activeLegRefs: Array<{ leg:CrosspointFlowLeg, flowId:string, nmosId:string }> = [];
        let senderInfoById: { [id:string]: { legs:CrosspointFlowLeg[], mxl:any, is07:any, codec:string, format:string, bitrate:CrosspointFlowBitrate, label:string } } = {};
        // Distinct flow signatures of all MXL senders → their attributes.
        // Receivers' caps are evaluated once per signature, not per sender.
        let mxlSenderSigs: { [sig:string]: { [cap:string]: any } } = {};
        // The same for IS-07 senders (WebSocket, MQTT), whose receivers say
        // in caps.event_types which events they take.
        let eventSenderSigs: { [sig:string]: { [cap:string]: any } } = {};
        // Every sender, for its hover card (pass 4, once the receivers that
        // take it are known).
        let cardSenders: CrosspointFlow[] = [];
        for(let dev of this.crosspointState.devices){
            let nodeLabel = nodeLabelByDev[dev.id] || "";
            let devIsVirtual = isVirtualByDev[dev.id] === true;
            for(let type of Object.keys(dev.senders || {})){
                for(let s of (dev.senders as any)[type] || []){
                    if(!s) continue;
                    let nmosId = (typeof s.id === "string" && s.id.startsWith("nmos_")) ? s.id.substring(5) : "";
                    const isMxl = s.capabilities?.transport === "mxl";
                    const isEventSender = s.capabilities?.transport === "websocket" || s.capabilities?.transport === "mqtt";
                    // MXL has no legs: no addresses, no ports, no interface
                    // bindings. Nor has IS-07: its endpoint is a WebSocket
                    // server or a broker (flow.is07).
                    let legs = (nmosId && !isMxl && !isEventSender) ? this.buildLegsFromNmos(nmosId) : [];
                    let codec = nmosId ? this.buildCodecFromManifest(nmosId) : "";
                    if(!codec && s.capabilities?.mediaTypes){
                        codec = this.mediaTypesToCodec(s.capabilities.mediaTypes);
                    }
                    let sf = s as CrosspointFlow;
                    sf.annotatable = !!(dev as CrosspointDevice).annotatable;
                    sf.notes = nmosId ? resourceNotes(this.nmosState?.senders?.[nmosId]) : null;
                    sf.legs = legs;
                    sf.codec = codec;
                    sf.mxl = isMxl ? this.buildMxlFromNmos(nmosId) : null;
                    sf.is07 = isEventSender ? this.buildIs07Endpoint(nmosId) : null;
                    const isEvent = s.capabilities?.transport === "websocket" || s.capabilities?.transport === "mqtt";
                    if((isMxl || isEvent) && nmosId){
                        const attrs = this.flowCapAttrs(nmosId);
                        sf.capSig = capSignature(attrs);
                        (isMxl ? mxlSenderSigs : eventSenderSigs)[sf.capSig] = attrs;
                    }
                    // BCP-008-02 sender health (device-computed worst-of-all).
                    sf.monitor = this.buildMonitorStatus(nmosId);
                    cardSenders.push(sf);
                    // Mark virtual-sender flows so the Details page can skip
                    // the multicast / port edit and Forget controls — those
                    // would either be rejected (IS-05 returns 405 on /staged
                    // for virtual senders) or futile (the next re-register
                    // brings the sender back).
                    if(devIsVirtual) sf.isVirtual = true;

                    if(s.active){
                        let dLabel = (dev as CrosspointDevice).displayLabel || dev.alias || dev.name || "";
                        for(let l of legs){
                            // A leg switched off sends to no group.
                            if(!l.dstIp || l.off) continue;
                            if(!activeLegIps[l.index]) activeLegIps[l.index] = {};
                            if(!activeLegIps[l.index][l.dstIp]) activeLegIps[l.index][l.dstIp] = [];
                            activeLegIps[l.index][l.dstIp].push({ id: s.id, label: dLabel + " / " + (s.alias || s.name), nmosId });
                            activeLegRefs.push({ leg: l, flowId: s.id, nmosId });
                        }
                    }

                    senderInfoById[s.id] = {
                        legs,
                        mxl:     sf.mxl,
                        is07:    sf.is07 || null,
                        codec,
                        format:  s.format || "",
                        bitrate: s.bitrate,
                        label:   this.buildConnectedSenderLabel(s.id)
                    };
                }
            }
        }

        // Mark the clashing legs. dupText pre-composes the tooltip ("who
        // else transmits to this group") so the UI needs no owner lookup.
        // Legs are rebuilt from the NMOS state on every enrich, so stale
        // flags cannot survive a conflict being resolved.
        // A sender passed through a gateway unchanged (an NMOS Federation copy without
        // NAT) shares its original's group by design: that pair is one stream, not a
        // clash (senderAlias.ts). Only owners that are a different stream count.
        const conn = NmosRegistryConnector.instance;
        for(let ref of activeLegRefs){
            let owners = activeLegIps[ref.leg.index]?.[ref.leg.dstIp] || [];
            let clashing = clashingOwners(ref.flowId, ref.nmosId, owners, (a, b) => !!conn?.sameStreamSenders(a, b));
            if(clashing.length > 0){
                ref.leg.dup = true;
                ref.leg.dupText = clashing.map(o => o.label).join(", ");
            }
        }

        // Pass 3: receivers + totals + per-device BCP-008 rollup + bandwidth
        let nodeSums:{ [nodeId:string]: { tx:BandwidthSum, rx:BandwidthSum } } = {};
        // Who takes each sender right now: "<Device> / <Receiver>".
        let receiversOf:{ [senderFlowId:string]: string[] } = {};
        const bcp008Enabled = this.settings?.bcp008?.enabled !== false;
        for(let dev of this.crosspointState.devices){
            if(dev.available) totals.devices.avail++;
            totals.devices.total++;

            // Worst BCP-008 status across the device's flows + how many
            // flows are affected — the matrix shows this on the collapsed
            // device row/column ("⚠ 3"). Inactive (0) and Healthy (1) are
            // fine; only PartiallyHealthy (2) and Unhealthy (3) count.
            // Tracked separately per direction: the sender COLUMN badge
            // only counts sender flows, the receiver ROW badge receivers.
            let monTx = { worst: 0, count: 0 };
            let monRx = { worst: 0, count: 0 };
            // Receivers of the device that run (IS-04 subscription.active):
            // what its "disconnect all" button would switch off, so without
            // the hidden ones (requestCovers).
            let receiversActive = 0;
            // Total bandwidth per leg of what the device sends and receives
            // (bandwidth.ts). Only streams that are on: active, the device
            // online, on the network (not MXL, not IS-07 events).
            let bwTx:BandwidthSum = emptySum();
            let bwRx:BandwidthSum = emptySum();
            const monTrack = (agg:{worst:number,count:number}, m:any) => {
                if(m && typeof m.status === "number" && m.status >= 2){
                    agg.count++;
                    if(m.status > agg.worst) agg.worst = m.status;
                }
            };

            for(let type of Object.keys(dev.senders || {})){
                for(let s of (dev.senders as any)[type] || []){
                    if(!s) continue;
                    if(s.available) totals.senders.avail++;
                    totals.senders.total++;
                    monTrack(monTx, (s as CrosspointFlow).monitor);
                    if(s.active && s.available && onTheNetwork(s.capabilities?.transport)){
                        let sId = (typeof s.id === "string" && s.id.startsWith("nmos_")) ? s.id.substring(5) : "";
                        addStream(bwTx, s.bitrate, enabledLegs(this.nmosState?.senderActiveData?.[sId]?.transport_params,
                            ((s as CrosspointFlow).legs || []).length || (this.nmosState?.senders?.[sId]?.interface_bindings || []).length));
                    }
                }
            }

            for(let type of Object.keys(dev.receivers || {})){
                for(let r of (dev.receivers as any)[type] || []){
                    if(!r) continue;
                    let connected = r.connectedFlow ? senderInfoById[r.connectedFlow] : null;
                    if(r.connectedFlow){
                        const dl = (dev as CrosspointDevice).displayLabel || dev.alias || dev.name || "";
                        (receiversOf[r.connectedFlow] = receiversOf[r.connectedFlow] || []).push((dl ? dl + " / " : "") + (r.alias || r.name));
                    }
                    let f = r as CrosspointFlow;
                    let nmosId = (typeof r.id === "string" && r.id.startsWith("nmos_")) ? r.id.substring(5) : "";
                    f.mxl = connected ? (connected.mxl || null) : null;
                    // IS-07: the WebSocket server or broker it reads from,
                    // which is its sender's.
                    f.is07 = (connected && connected.is07) ? connected.is07 : null;
                    f.annotatable = !!(dev as CrosspointDevice).annotatable;
                    f.notes = nmosId ? resourceNotes(this.nmosState?.receivers?.[nmosId]) : null;
                    // BCP-004-01 for MXL receivers — BCP-007-03 requires a
                    // Controller to evaluate them. RTP receivers keep the
                    // type + transport check for now.
                    if(f.capabilities?.transport === "mxl" && nmosId){
                        f.capOk = this.receiverAcceptedSigs(nmosId, mxlSenderSigs);
                    }
                    // IS-07 receivers too: their event_types (with the
                    // wildcards IS-07 allows) say which events they take.
                    if((f.capabilities?.transport === "websocket" || f.capabilities?.transport === "mqtt") && nmosId){
                        f.capOk = this.receiverAcceptedSigs(nmosId, eventSenderSigs);
                    }
                    if(connected){
                        f.legs    = connected.legs;
                        f.codec   = connected.codec;
                        f.format  = connected.format;
                        f.bitrate = connected.bitrate;
                        f.connectedSenderId    = r.connectedFlow;
                        f.connectedSenderLabel = connected.label;
                    }else{
                        f.legs    = [];
                        f.codec   = "";
                        f.format  = "";
                        f.bitrate = { v: 0, hint: "unknown" };
                        f.connectedSenderId    = "";
                        f.connectedSenderLabel = "";
                    }
                    // BCP-008-01 receiver health + BCP-004-01 capability
                    // summary (shown in the matrix hover detail).
                    f.monitor   = this.buildMonitorStatus(nmosId);
                    f.capLimits = nmosId ? this.buildReceiverCapsSummary(nmosId) : "";
                    monTrack(monRx, f.monitor);
                    // The receiver dialog (senderCard.receiverCard).
                    try{
                        f.card = receiverCard({
                            available: !!f.available, active: !!f.active,
                            transport: f.capabilities?.transport || "",
                            format: f.format || "", codec: f.codec || "", bitrate: f.bitrate,
                            legs: f.legs || [], mxl: f.mxl || null, is07: f.is07 || null,
                            connectedLabel: f.connectedSenderLabel || "",
                            capLimits: f.capLimits || "",
                            bcp008Enabled,
                            monitor: f.monitor || null,
                        });
                    }catch(e){ f.card = undefined; }
                    // A receiver takes its connected sender's bitrate, on the
                    // legs it has enabled itself. Taking from a sender the
                    // registry does not have: counted, bitrate unknown.
                    if(r.active && r.available && onTheNetwork(r.capabilities?.transport)){
                        if(connected){
                            addStream(bwRx, connected.bitrate, enabledLegs(this.nmosState?.receiverActiveData?.[nmosId]?.transport_params,
                                Math.min(connected.legs.length || 2, (this.nmosState?.receivers?.[nmosId]?.interface_bindings || []).length || 1)));
                        }else{
                            addUnknown(bwRx);
                        }
                    }
                    if(r.active && !r.hidden) receiversActive++;
                    if(r.available) totals.receivers.avail++;
                    totals.receivers.total++;
                }
            }

            (dev as CrosspointDevice).monitorSummaryTx = monTx;
            (dev as CrosspointDevice).monitorSummaryRx = monRx;
            (dev as CrosspointDevice).receiversActive = receiversActive;
            (dev as CrosspointDevice).bandwidth = bandwidthOf(bwTx, bwRx);
            const nodeId = (dev as CrosspointDevice).nodeId;
            if(nodeId){
                const n = nodeSums[nodeId] || { tx: emptySum(), rx: emptySum() };
                nodeSums[nodeId] = { tx: mergeSums(n.tx, bwTx), rx: mergeSums(n.rx, bwRx) };
            }
        }
        // The node's total: the sum of its devices (the Details page shows it
        // on the node's group header).
        let nodeBandwidth:{ [nodeId:string]: Bandwidth } = {};
        for(const id of Object.keys(nodeSums)){ nodeBandwidth[id] = bandwidthOf(nodeSums[id].tx, nodeSums[id].rx); }
        (this.crosspointState as CrosspointState).nodeBandwidth = nodeBandwidth;
        // The node's sorting number: the lowest of its devices, which is
        // where it stands in the order (the Details page shows it on the
        // node's head).
        let nodeNum:{ [nodeId:string]: number } = {};
        for(const d of (this.crosspointState.devices || []) as CrosspointDevice[]){
            if(d.nodeId && d.num > 0 && !(nodeNum[d.nodeId] <= d.num)){ nodeNum[d.nodeId] = d.num; }
        }
        (this.crosspointState as CrosspointState).nodeNum = nodeNum;

        // Pass 4: the hover card of every sender (senderCard.ts).
        for(const sf of cardSenders){
            try{
                sf.card = senderCard({
                    available: !!sf.available, active: !!sf.active,
                    transport: sf.capabilities?.transport || "",
                    format: sf.format || "", codec: sf.codec || "", bitrate: sf.bitrate,
                    manifestOk: !!sf.manifestOk,
                    legs: sf.legs || [], mxl: sf.mxl || null, is07: sf.is07 || null,
                    receivers: receiversOf[sf.id] || [],
                    bcp008Enabled,
                    monitor: sf.monitor || null,
                });
            }catch(e){ sf.card = undefined; }
        }

        (this.crosspointState as CrosspointState).totals = totals;
        (this.crosspointState as CrosspointState).detectedDevices = this.buildDetectedDevices();
        // Active multicast owners per (leg → IP) — the Details page checks
        // its live leg-edit input against this ("does this IP collide?").
        (this.crosspointState as CrosspointState).activeLegIps = activeLegIps;
        // Lets the matrix hide the status hearts entirely when the feature
        // is switched off (vs. grey "device doesn't support it" hearts).
        (this.crosspointState as any).bcp008Enabled = this.settings?.bcp008?.enabled !== false;
        // Off in Setup: the pages hide what activates or deactivates a sender.
        (this.crosspointState as any).senderActivation = senderActivationAllowed(this.settings);
        // Multicast DHCP on: an emptied address in the sender dialog falls
        // back to the sender's reserved pool address (setMulticast).
        (this.crosspointState as any).multicastDhcp = !!MulticastLeaseManager.instance?.isEnabled();

        // The tags the Details page offers to group devices by, user tags
        // first, each with the number of devices that carry it.
        const tagNames: { [key:string]: { key:string, label:string, devices:number } } = {};
        for(const dev of this.crosspointState.devices){
            for(const t of ((dev as CrosspointDevice).groupTags || [])){
                (tagNames[t.key] ||= { key: t.key, label: t.label, devices: 0 }).devices++;
            }
        }
        (this.crosspointState as any).groupTagNames = Object.values(tagNames).sort((a, b) => {
            const ua = a.key.startsWith("user:"), ub = b.key.startsWith("user:");
            return ua !== ub ? (ua ? -1 : 1) : a.label.localeCompare(b.label);
        });

        try{ this.enrichChannelMaps(); }catch(e:any){
            SyncLog.log("warn", "Crosspoint", "IS-08 Channel Map not built: " + (e?.message || e));
        }

        // Drop cache entries for devices that no longer exist. Both caches
        // are keyed by crosspoint device id and were only ever written —
        // forgotten devices and old nmosgrp_<md5> keys (the hash changes
        // when a group is renamed) stayed for the process lifetime.
        try{
            let liveIds = new Set<string>();
            for(const d of (this.crosspointState as CrosspointState).devices){
                if(d && typeof d.id === "string"){ liveIds.add(d.id); }
            }
            for(const k of Object.keys(this.nodeLabelCache)){
                if(!liveIds.has(k)){ delete this.nodeLabelCache[k]; }
            }
            for(const k of Object.keys(this.nodeIdCache)){
                if(!liveIds.has(k)){ delete this.nodeIdCache[k]; }
            }
            for(const k of Object.keys(this.assetCache)){
                if(!liveIds.has(k)){ delete this.assetCache[k]; }
            }
        }catch(e){}
    }

    /** BCP-008 status for one flow, or undefined when nothing monitors it.
     *  `detail` breaks the four status domains down for the tooltip, e.g.
     *  "Link ✓ · Connection ⚠ · Sync ✓ · Stream ✗" (receiver) or
     *  "Link ✓ · Transmission ✓ · Sync ✓ · Essence ✓" (sender). */
    private buildMonitorStatus(nmosId:string): { status:number, message:string, detail:string, counter:number, syncSource:string, domains:Array<{label:string,status:number,counter:number,message:string}> } | undefined {
        if(!nmosId) return undefined;
        try{
            let st = Bcp008Monitor.instance?.getStatus(nmosId);
            if(!st) return undefined;
            let labels:Array<[string,string]> = st.kind === "receiver"
                ? [["link","Link"],["path","Connection"],["sync","Sync"],["payload","Stream"]]
                : [["link","Link"],["path","Transmission"],["sync","Sync"],["payload","Essence"]];
            // Shared 0..3 scale (link: AllUp/SomeDown/AllDown maps the same):
            // 1 = fine, 2 = degraded, 3 = down, 0 = inactive/not used.
            const sym = (v:number) => v === 1 ? "✓" : v === 2 ? "⚠" : v === 3 ? "✗" : "–";
            let d:any = st.domains || {};
            let domains:Array<{label:string,status:number,counter:number,message:string}> = [];
            // "Overall counter" = MAX of the domain counters, not the sum: a
            // single incident typically bumps ALL four domains at once and
            // should read as 1, not 4.
            let counter = 0;
            let parts:string[] = [];
            for(let [k, l] of labels){
                let dv = d[k];
                if(!dv || typeof dv.s !== "number") continue;
                let c = (typeof dv.c === "number") ? dv.c : 0;
                counter = Math.max(counter, c);
                domains.push({ label: l, status: dv.s, counter: c, message: (typeof dv.m === "string") ? dv.m : "" });
                // Colour = CURRENT state; the counter in parens is history
                // (transitions since the last reset), not the state itself.
                parts.push(l + " " + sym(dv.s) + " (" + c + ")");
            }
            // The clock the device says it is locked to (BCP-008 4p10). Empty
            // when the device does not report one.
            let syncSource = (typeof (st as any).syncSource === "string") ? (st as any).syncSource : "";
            return { status: st.status, message: st.message || "", detail: parts.join(" · "), counter, syncSource, domains };
        }catch(e){ return undefined; }
    }

    // BCP-004-01 receiver capabilities as hover text (receiverCaps.capsSummary):
    // one line per constraint set, "\n"-separated.
    private buildReceiverCapsSummary(nmosId:string): string {
        try{
            return capsSummary(this.nmosState?.receivers?.[nmosId]?.caps);
        }catch(e){ return ""; }
    }

}


export interface CrosspointEndpoint {
    type: "flow" | "device" | "channel",
    id: string
};

export interface CrosspointCapabilities {
    mediaTypes:string[],
    transport:string,
    dash7:boolean
};

export interface CrosspointFlowBitrate {
    v:number,
    hint:string
}

export interface CrosspointFlowLeg {
    index:number,
    dstIp:string,
    dstPort:string|number,
    srcIp:string,
    // rtp_enabled false in the sender's IS-05 /active: the leg sends nothing.
    off?:boolean,
    // Duplicate-multicast detection (enrichCrosspointState): set when
    // another ACTIVE sender transmits to the same group on the same leg.
    // dupText names the other owner(s) for the DUP badge tooltip.
    dup?:boolean,
    dupText?:string
}


export interface CrosspointFlow {
    id:string,
    order : number,
    available:boolean,
    active:boolean,
    num:number,
    dynamic:boolean,
    name:string,

    alias:string,
    hidden:boolean,

    connectedFlow:string,

    type:"video" | "audio" | "data" | "mqtt" | "websocket" | "audiochannel" | "unknown",
    format: string,
    manifestOk:boolean,
    capabilities:CrosspointCapabilities,
    capLimits:string,
    channelNumber: number,
    sourceNumber: number,
    bitrate:CrosspointFlowBitrate,
    // Optional: raw SDP shipped with virtual senders so the Details page
    // can show it without a manifest fetch (there is no real device to
    // fetch from).
    sdp?:string,

    // Enrichment computed by CrosspointAbstraction.enrichCrosspointState.
    // The UI consumes these directly instead of re-deriving them from the
    // raw NMOS state.
    legs?:CrosspointFlowLeg[],
    codec?:string,
    // BCP-007-03: an MXL flow has no addresses, it has a domain and a flow
    // id (sender: its /active; receiver: those of the connected sender).
    mxl?:{ domainId:string, flowId:string } | null,
    // IS-07: where the events are -- "WS" and the WebSocket server, or
    // "MQTT" and the broker (sender: its /active; receiver: its sender's).
    is07?:{ tag:string, host:string, tip:string } | null,
    // Sender: the hover card in the matrix (senderCard.ts) -- state, format,
    // addresses, the receivers taking it, BCP-008 health or that none is read.
    // Receiver: the same for its dialog (receiverCard) -- what it takes from
    // which sender, what it accepts, its health.
    card?:SenderCard,
    // BCP-004-01 compatibility, computed here so the UI only compares:
    // sender — signature of the flow attributes receivers' caps test against;
    // receiver — the signatures its caps accept (only set where evaluated).
    capSig?:string,
    capOk?:string[],
    // IS-13: the Node behind this flow offers the Annotation API, so the
    // label can be changed on the device itself.
    annotatable?:boolean,
    // Its description and tags (annotationNotes.ts); null without any.
    notes?:ResourceNotes | null,
    // IS-08, from the device's Channel Map. Sender: where its channels come
    // from, in runs. Receiver: which output channels its channels feed.
    channelSources?:ChannelMapSegment[],
    channelTargets?:ChannelMapTarget[],
    // Receiver-only: identity + display label of the currently-connected
    // sender (mirrored from the sender side so the Details page can show
    // "← <Device> / <Sender>" without a second lookup).
    connectedSenderId?:string,
    connectedSenderLabel?:string,
    // True when this sender lives on our own virtual NMOS device. The
    // Details page uses this to hide leg / multicast edit controls that
    // would be rejected (IS-05 PATCH returns 405 on virtual senders).
    isVirtual?:boolean,
    // BCP-008 health as reported by the device's NcSender/ReceiverMonitor
    // via IS-12: 0 inactive, 1 healthy, 2 partially healthy, 3 unhealthy.
    // Absent when the device publishes no status monitor for this flow.
    // `detail` is the four-domain breakdown for the tooltip, `counter` the
    // summed transition counters (history, NOT current state), `domains`
    // the per-domain rows for the status modal.
    monitor?:{ status:number, message:string, detail?:string, counter?:number, syncSource?:string, domains?:Array<{label:string,status:number,counter:number,message:string}> }
};



export interface CrosspointDevice {
    id:string,
    order:number,
    available:boolean,
    num:number,
    dynamic:boolean,
    name:string,
    ip:string,
    alias:string,
    hidden:boolean,
    senderIds:string[],
    receiverIds:string[],
    connectedFlows:string[],

    senders:  {
        audio: CrosspointFlow[],
        audiochannel:CrosspointFlow[],
        video: CrosspointFlow[],
        data: CrosspointFlow[],
        websocket:CrosspointFlow[],
        mqtt: CrosspointFlow[],
        unknown: CrosspointFlow[],
    },
    receivers:  {
        audio: CrosspointFlow[],
        audiochannel:CrosspointFlow[],
        video: CrosspointFlow[],
        data: CrosspointFlow[],
        websocket:CrosspointFlow[],
        mqtt: CrosspointFlow[],
        unknown: CrosspointFlow[],
    },

    // Enrichment computed by CrosspointAbstraction.enrichCrosspointState.
    // Optional so the worker thread, which constructs the bare device
    // record, doesn't need to know about the post-enrichment fields.
    nodeLabel?:string,
    // Raw registry node label + operator node alias — the rename modal
    // shows the origin, nodeLabel above already has the alias applied.
    nodeLabelRaw?:string,
    nodeAlias?:string,
    // The whole node is hidden in the matrix (state/hiddenNodes.json).
    nodeHidden?:boolean,
    // Manufacturer and product name (assetInfo.ts), of the device and its node.
    asset?:AssetInfo | null,
    nodeAsset?:AssetInfo | null,
    // Description and tags (annotationNotes.ts), of the device and its node.
    notes?:ResourceNotes | null,
    nodeNotes?:ResourceNotes | null,
    groupTags?:GroupTag[],
    // NMOS Node id backing this device (cached across offline transitions).
    // The Details page groups devices that share a node under one header.
    nodeId?:string,
    gmid?:string,
    gmidLocked?:boolean,
    deviceUrl?:string,
    isVirtual?:boolean,
    // Rank of the device when the Crosspoint page sorts by name or by type
    // (deviceOrder.viewRanks); by number it keeps the order it is sent in.
    sortRank?:{ name:number, type:number },
    // IS-08 Channel Map, names resolved (see enrichChannelMaps). `error` is
    // set when the last read failed; inputs/outputs are then the last good
    // read, or empty. `sharedWith`: other devices served by the same API.
    channelMap?:{
        readAt:number,
        error:string,
        sharedWith:string[],
        inputs:ChannelMapInput[],
        outputs:Array<ChannelMapOutput & { segments:ChannelMapSegment[] }>,
    },
    // Final display name + tooltip — single source of truth for every UI
    // page (see composeDeviceLabel). UI renders these verbatim.
    displayLabel?:string,
    displayTooltip?:string,
    // Device-only name (no "<Node> - " prefix) for use where the node
    // label is already shown as a group header on the Details page.
    displayLabelShort?:string,
    // BCP-008 rollup across the device's flows: worst status (0 = all
    // fine, 2 = partially healthy, 3 = unhealthy) and the number of flows
    // currently affected — the matrix badge shows "⚠ <count>". Tracked
    // per direction so the sender column only reports sender health.
    monitorSummaryTx?:{ worst:number, count:number },
    // IS-13: the Node behind this device offers the Annotation API.
    annotatable?:boolean,
    monitorSummaryRx?:{ worst:number, count:number },
    // Running receivers of the device (the matrix's "disconnect all").
    receiversActive?:number,
    // What the device sends and receives, per leg (bandwidth.ts).
    bandwidth?:Bandwidth
  }
export interface CrosspointTotals {
    devices:   { avail:number, total:number },
    senders:   { avail:number, total:number },
    receivers: { avail:number, total:number }
}
export interface CrosspointState {
    devices: CrosspointDevice[],
    // Filled by enrichCrosspointState on the main thread. Optional because
    // the worker emits a bare state without these fields.
    totals?:CrosspointTotals,
    detectedDevices?:Array<{ id:string, label:string, match:string, url:string }>,
    // Every ACTIVE sender per (leg index → multicast IP). The Details page
    // live-edit conflict check looks typed-in addresses up here instead of
    // re-scanning all devices client-side.
    activeLegIps?:{ [legIndex:number]: { [ip:string]: Array<{id:string,label:string}> } },
    // Per NMOS node id: the sum of its devices' bandwidth.
    nodeBandwidth?:{ [nodeId:string]: Bandwidth }
    nodeNum?:{ [nodeId:string]: number }
}


export interface CrosspointShadowFlow {
    id:string,
    num:number,
    order : number,
    name:string,
    type:"video" | "audio" | "data" | "mqtt" | "websocket" | "audiochannel" | "unknown",
    channelNumber: number,
};

// Whether an auto-activated sender can be connected to: an MXL sender once its
// /active names the flow and domain (it has no SDP), any other once its SDP has
// a media section.
function senderReady(info: CrosspointConnectionSenderInfo | null): boolean {
    if(!info){ return false; }
    if(info.transport == "mxl"){ return !!info.mxl; }
    if(info.transport == "websocket" || info.transport == "mqtt"){ return !!info.is07; }
    return !!info.manifestFile && /\r?\nm=/.test(info.manifestFile);
}

export interface CrosspointConnectionSenderInfo {
    senderId:string,
    manifestFile:string,
    interfaces:any[],
    active:boolean,
    error:string,
    transport:string,
    // The MXL flow and domain an MXL sender writes, from its IS-05 /active.
    mxl?:{flowId:string, domainId:string}
    // Whether that /active has the MXL sender switched on.
    mxlEnabled?:boolean
    // IS-07: the parameters a receiver is staged with (WebSocket server or
    // broker and topic), from the sender's IS-05 /active.
    is07?:{ [param:string]: any }
}

export interface CrosspointShadowDevice {
    id:string,
    num:number,
    order:number,
    name:string,
    senders:  {
        audio: { [name: string]: CrosspointShadowFlow },
        audiochannel: { [name: string]: CrosspointShadowFlow },
        video: { [name: string]: CrosspointShadowFlow },
        data: { [name: string]: CrosspointShadowFlow },
        websocket: { [name: string]: CrosspointShadowFlow },
        mqtt: { [name: string]: CrosspointShadowFlow },
        unknown: { [name: string]: CrosspointShadowFlow },
    },
    receivers:  {
        audio: { [name: string]: CrosspointShadowFlow },
        audiochannel: { [name: string]: CrosspointShadowFlow },
        video: { [name: string]: CrosspointShadowFlow },
        data: { [name: string]: CrosspointShadowFlow },
        websocket: { [name: string]: CrosspointShadowFlow },
        mqtt: { [name: string]: CrosspointShadowFlow },
        unknown: { [name: string]: CrosspointShadowFlow },
    },
    
  }
export interface CrosspointShadowState {
    devices: {
        [name: string]: CrosspointShadowDevice
    }

}


