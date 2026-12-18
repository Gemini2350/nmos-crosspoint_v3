/* 
    NMOS Crosspoint
    Copyright (C) 2021 Johannes Grieb
*/

import * as WebSocket from "ws";
import { annotationHref, annotationHrefs, annotationPath, buildLabelPatch, annotationErrorText, AnnotationKind } from "./annotation";
import { EndpointMemory, tryEndpoints, deviceRequest, allUnreachable } from "./deviceEndpoints";
import { channelMapHrefs, activationBody } from "./is08";
import { SettleTimer } from "./settleTimer";
import { failedBecause, deviceErrorText } from "./deviceError";
import * as dns from "dns";
import axios from "axios";
import { SyncObject } from "./SyncServer/syncObject";
import { Subject } from "rxjs";

import { setTimeout as sleep } from 'node:timers/promises'

import { LoggedError, SyncLog } from "./syncLog";

import {MdnsService} from "./mdnsService"
import { QUERY_SERVICES, REGISTER_SERVICES, parseTxt, readAnnouncement, pickApi, FoundApi } from "./registryDiscovery";
import { PeerDiscovery, NODE_SERVICE } from "./peerDiscovery";
import { NmosNodeApi } from "./NmosNode/NmosNodeApi";

import * as jsonpatch from 'fast-json-patch';


import * as sdpTransform from 'sdp-transform';
import { CrosspointAbstraction, CrosspointConnectionSenderInfo } from "./crosspointAbstraction";
import { MxlEndpoint, SR_CTRL_TYPES, TRANSPORT_MXL, selectControlHrefs, transportKind, joinHref, mxlEndpointFromActive, resolvedMxlEndpoint, buildMxlReceiverPatch, buildDisconnectPatch, buildRtpTransportParams, buildSenderEnablePatch, legCountOf, legsSwitchedOff, ActivationResult, masterEnableRefused, usesMulticastLease, hasRtpDestination, isIs07Kind, is07EndpointFromActive, buildIs07ReceiverPatch } from "./nmosConnectionPatch";
import { MulticastLeaseManager, RENEW_ADDRESS } from "./multicastLeaseManager";
import { LinkOffsetInfo, LinkOffsetValue, NO_LINK_OFFSET, linkOffsetInfo, linkOffsetLegs, linkOffsetProblem, buildLinkOffsetPatch, linkOffsetRefused, offsetText } from "./linkOffset";
import { sameStream } from "./senderAlias";
import { LeaseRetryGate } from "./leaseRetry";
import { receiverActiveRead, transportFamily, mxlReceiverReads } from "./transport";
import { MxlSenderSeen, MxlRetry, mxlSenderStep, mxlPendingFollow, mxlRepatchTargets, mxlRepatchKey, mxlRepatchEligible, mxlSettleClaim, mxlNamedSender, receiverActiveChanged, ReadOrder } from "./mxlFollow";

const fs = require("fs");



/** How long a sender's new bitrate must hold before it moves pool. */
const POOL_SETTLE_MS = 3000;

/** What Auto-Activate Sender did to the legs of a sender that was on. */
export interface LegsOn {
    legs: number[];                  // legs that were off, [] = nothing to do
    total: number;                   // legs the sender has
    result: ActivationResult|null;   // the PATCH, null = none sent
    conflict: string;                // why none was sent
    logged?: boolean;                // a connect has written it to the log
}

export class NmosRegistryConnector {
    private logReset = true;
    // Multicast DHCP: one reconcile PATCH per sender at a time, growing waits.
    private leaseRetry = new LeaseRetryGate();
    static instance:null|NmosRegistryConnector = null;
    public syncNmos: SyncObject;
    public syncConnectionState: SyncObject;

    public static registerHook(type:"nodes"|"devices"|"flows"|"senders"|"receivers"|"sources"|"sendersManifestDetail", callback: (id:string, data:any) => any){
        this.hookCallbackList[type].push(callback);
        if(NmosRegistryConnector.instance){
            Object.keys(NmosRegistryConnector.instance.nmosState[type]).forEach((item)=>{
                callback(item, NmosRegistryConnector.instance.nmosState[type][item]);
            });
        }
    }

    public static registerModifier(type:"nodes"|"devices"|"flows"|"senders"|"receivers"|"sources"|"sendersManifestDetail", callback: (id:string, data:any) => any){
        this.modifierCallbackList[type].push(callback);
    }

    static hookCallbackList = {
        "nodes" : [],
        "devices" : [],
        "sources" : [],
        "senders" : [],
        "receivers" : [],
        "flows" : [],
        "sendersManifestDetail":[]
    }

    static modifierCallbackList = {
        "nodes" : [],
        "devices" : [],
        "sources" : [],
        "senders" : [],
        "receivers" : [],
        "flows" : [],
        "sendersManifestDetail":[]
    }

    settings:any = {};

    // IS-04 peer-to-peer: reads the Nodes announced via mDNS while no Query
    // API is connected, and stops as soon as one is (see peerDiscovery.ts).
    public p2p: PeerDiscovery;
    private p2pEvaluating = false;

    constructor(config:any, loaddev = false) {
        this.settings = config;
        NmosRegistryConnector.instance = this;
        this.syncNmos = new SyncObject("nmos", this.nmosState);
        this.syncConnectionState = new SyncObject("nmosConnectionState");
        this.p2p = new PeerDiscovery({
            // Peer-to-peer resources take the same path as registry grains,
            // stamped with their Node as source ("p2p:<ip>:<port>").
            apply: (type, items, source, version) => this.updateState({ grain: { topic: "/" + type + "/", data: items } }, version, source),
            idsOf: (type, source) => Object.keys(this.nmosState[type] || {}).filter((id) => this.nmosState[type][id]?.["_sourceRegistry"] === source),
            versionOf: (type, id, source) => {
                const it = this.nmosState[type]?.[id];
                return (it && it["_sourceRegistry"] === source && typeof it.version === "string") ? it.version : "";
            },
            registryConnected: () => Object.values(this.connections).some((c:any) => c?.ws?.readyState === WebSocket.OPEN),
            enabled: () => this.settings?.registryDiscovery?.peerToPeer !== false,
            wantedVersions: () => this.registryVersionList,
            query: () => this.mdnsQuery(),
            // Our own virtual Node cannot register without a registry: its
            // resources are fed in directly instead (copies: updateState
            // stamps what it is given).
            localResources: () => {
                if(this.settings?.virtualNode?.enabled !== true || !NmosNodeApi.instance) return null;
                return JSON.parse(JSON.stringify(NmosNodeApi.instance.getResources()));
            },
            changed: () => this.updateSyncConnectionState(),
        });

        this.registryVersionList = this.settings.nmos.registryVersions;
        this.connectVersionList = this.settings.nmos.connectVersions

        // TODO dev cleanup
        //if(loaddev){
        if(false){
            try {
                let rawFile = fs.readFileSync("./state/devnmosstate/devnmosstate.json");
                let nmosDev = JSON.parse(rawFile);

                for(let type in nmosDev){
                    for(let path in nmosDev[type]){
                        let postData = nmosDev[type][path];
                            NmosRegistryConnector.modifierCallbackList[type].forEach((f)=>{
                                postData = f(path, postData);
                            })
                            this.nmosState[type][path] = postData;
                            NmosRegistryConnector.hookCallbackList[type].forEach((f)=>{
                                f(path, postData);
                            })
                    }
                }

            } catch (e) {}
            this.scheduleSyncNmos();
            this.updateCrosspoint();
        }
        // ----- dev cleanup

        
        this.settings.staticNmosRegistries.forEach((staticRegistry) => {
            // An empty IP means "no static registry configured" — skip it so
            // the discovery cascade (unicast DNS-SD, then mDNS) can take over.
            if(!staticRegistry || !staticRegistry.ip || !staticRegistry.port) return;
            try {
                let registry: NmosRegistry = {
                    ip: staticRegistry.ip,
                    port: staticRegistry.port,
                    priority: staticRegistry.priority,
                    source: "static",
                    domain: staticRegistry.domain,
                };
                this.addRegistry(registry);
                SyncLog.log("info","NMOS Settings","Adding Static Registry: "+ JSON.stringify(staticRegistry) );
            } catch (e) {
                SyncLog.log("error","NMOS Settings","Can not add Static Registry: "+ JSON.stringify(staticRegistry) );
            }
        });

        // Unicast DNS-SD discovery runs first (default ON) — one DNS query
        // round against the search domain is cheap and instant. mDNS follows
        // as the fallback; the source ranking inside addRegistry() makes
        // sure a DNS-SD result outranks mDNS and a static entry beats both.
        //
        // Ranking alone was not enough: mDNS answers fly around the LAN all
        // the time (every controller's query triggers a multicast answer we
        // see too), so an mDNS registry could be connected BEFORE the first
        // DNS-SD pass had even returned — and stayed until the next pass, up
        // to 60 s later. mDNS answers now wait at a gate until that first
        // pass is done (capped, so a dead DNS server cannot hold the fallback
        // back for long).
        this.runDiscoveryPass();
        // While we are on mDNS — or on nothing — DNS-SD is asked again every
        // 10 s, so a unicast registry that shows up late takes over within
        // seconds instead of a minute. On unicast/static the 60 s rhythm is
        // plenty.
        this.dnssdQueryInterval = setInterval(() => {
            const onFallback = this.nmosRegistryList.length === 0 ||
                this.nmosRegistryList.every((r) => r.source === "mdns");
            if(onFallback || Date.now() - this.lastDnssdRun >= 60000){
                this.dnssdQuery().catch(()=>{});
            }
        }, 10000);

        setTimeout(()=>{
            this.mdnsQuery();
        },5000);
        this.mdnsQueryInterval = setInterval(() => {
            this.mdnsQuery();
        }, 20000);

        // mDNS answers: per announced instance (PTR) its SRV, TXT and A
        // record, from the answers or the additional records.
        MdnsService.registerHook((response) => {
            try{
                const records: any[] = [...(response?.answers || []), ...(response?.additionals || [])];
                const same = (a: any, b: any) => ("" + a).toLowerCase().replace(/\.$/, "") === ("" + b).toLowerCase().replace(/\.$/, "");
                const nodeInstances = new Set<string>();
                for (const ptr of records) {
                    if (ptr?.type !== "PTR") continue;
                    const service = ("" + ptr.name).replace(/\.local\.?$/i, "");
                    if (service.toLowerCase() === NODE_SERVICE) {
                        // Peer-to-peer: a Node and its Node API.
                        if (!this.p2p?.active) continue;
                        const instance = "" + ptr.data;
                        nodeInstances.add(instance.toLowerCase());
                        if (ptr.ttl === 0) { this.p2p.goodbye(instance); continue; }
                        const srv = records.find((r) => r?.type === "SRV" && same(r.name, instance));
                        if (!srv || !srv.data?.port) continue;
                        const a = records.find((r) => r?.type === "A" && same(r.name, srv.data.target));
                        if (!a || !a.data) continue;
                        const txt = records.find((r) => r?.type === "TXT" && same(r.name, instance));
                        this.p2p.announced(instance, a.data, srv.data.port, parseTxt(txt ? txt.data : []));
                        continue;
                    }
                    const kind = QUERY_SERVICES.includes(service) ? "query" : REGISTER_SERVICES.includes(service) ? "register" : "";
                    if (!kind) continue;
                    const instance = ptr.data;
                    const srv = records.find((r) => r?.type === "SRV" && same(r.name, instance));
                    if (!srv || !srv.data?.port) continue;
                    const a = records.find((r) => r?.type === "A" && same(r.name, srv.data.target));
                    if (!a || !a.data) continue;
                    const txt = records.find((r) => r?.type === "TXT" && same(r.name, instance));
                    this.announced(kind, "mDNS " + instance, a.data, srv.data.port, parseTxt(txt ? txt.data : []), "mdns", "");
                }
                // A Node announces a changed ver_ counter with its TXT record
                // alone (RFC 6762 8.4), without the PTR.
                if (this.p2p?.active) {
                    for (const t of records) {
                        if (t?.type !== "TXT" || t.ttl === 0) continue;
                        const name = "" + t.name;
                        if (nodeInstances.has(name.toLowerCase()) || !this.p2p.knows(name)) continue;
                        this.p2p.txtUpdated(name, parseTxt(t.data));
                    }
                }
            }catch(e){}
        });
    }

    private mdnsQuery() {
        // Nodes are asked for only while peer-to-peer runs.
        const services = [...QUERY_SERVICES, ...REGISTER_SERVICES];
        if(this.p2p?.active){ services.push(NODE_SERVICE); }
        MdnsService.query({
            questions: services.map((svc) => ({ name: svc + ".local", type: "PTR", class: "IN" })),
        });
    }

    // ---- What the registry announces ------------------------------------
    // IS-04 Discovery, Registered Operation: the crosspoint reads from the
    // Query API (_nmos-query._tcp); the virtual Node registers at the
    // Registration API (_nmos-register._tcp, _nmos-registration._tcp for
    // v1.2 and earlier). They may sit on different hosts and ports. Each
    // announcement says by TXT which versions, protocol and authorization
    // the API has, and its priority.

    // Registration APIs found, by source and endpoint. An entry that is not
    // announced again within REGISTRATION_MAX_AGE_MS is gone (two missed
    // unicast passes at the 60 s rhythm, several mDNS rounds).
    private registrationApis: Map<string, FoundApi> = new Map();
    private static readonly REGISTRATION_MAX_AGE_MS = 150000;
    private lastRegistrationApi = "";
    // Announcements we cannot use, logged once each.
    private skippedAnnouncements: Set<string> = new Set();

    /** One announced API: checked against its TXT records and handed on —
     *  a Query API to addRegistry(), a Registration API to the list the
     *  virtual Node picks from. */
    private announced(kind: "query" | "register", name: string, ip: string, port: number, txt: { [k: string]: string }, source: "mdns" | "dnssd", domain: string){
        // The Query API in every version we can read; the Registration API in
        // the one the virtual Node registers with.
        const wanted = kind === "query" ? (this.registryVersionList || []) : ["v1.3"];
        const ann = readAnnouncement(txt, wanted);
        const what = (kind === "query" ? "Query API" : "Registration API") + " " + name + " (" + ip + ":" + port + ")";
        if (!ann.ok) {
            const key = what + " " + ann.why;
            if (!this.skippedAnnouncements.has(key)) {
                this.skippedAnnouncements.add(key);
                SyncLog.log(ann.fault ? "warning" : "info", "NMOS Settings", "Not using " + what + ": " + ann.why + ".");
            }
            return;
        }
        if (kind === "query") {
            const registry: NmosRegistry = { ip, port, priority: ann.pri, source, domain };
            if (source === "mdns") this.offerMdnsRegistry(registry);
            else this.addRegistry(registry);
            return;
        }
        const key = source + " " + ip + ":" + port;
        const prev = this.registrationApis.get(key);
        this.registrationApis.set(key, { ip, port, priority: ann.pri, source, domain, seen: Date.now() });
        if (!prev || prev.priority !== ann.pri) this.currentRegistrationApi();
    }

    /** The DNS server did not answer: the Registration APIs found in
     *  `domain` count as still announced. */
    private keepRegistrationApis(source: "dnssd", domain: string){
        const now = Date.now();
        for(const api of Array.from(this.registrationApis.values())){
            if(api.source === source && api.domain === domain) api.seen = now;
        }
    }

    /** Where the virtual Node registers when it uses what the network
     *  announces: of the Registration APIs found, the one of the best source
     *  with the lowest TXT pri. A change is logged. */
    public currentRegistrationApi(): { ip: string, port: number, source: string } | null {
        const best = pickApi(this.registrationApis, Date.now(), NmosRegistryConnector.REGISTRATION_MAX_AGE_MS);
        const now = best ? best.source + " " + best.ip + ":" + best.port : "";
        if (now !== this.lastRegistrationApi) {
            this.lastRegistrationApi = now;
            SyncLog.log("info", "NMOS Settings", best
                ? "Registration API announced (" + best.source + "): " + best.ip + ":" + best.port + ", pri " + best.priority + "."
                : "No Registration API announced any more.");
        }
        return best ? { ip: best.ip, port: best.port, source: best.source } : null;
    }

    // ---- mDNS waits for unicast -------------------------------------------
    // Closed while a discovery pass is waiting for its first DNS-SD answer;
    // mDNS registries seen meanwhile are parked and handed to addRegistry()
    // once it opens — where the ranking drops them if unicast found one.
    private discoveryGateOpen = false;
    private discoveryGateTimer: any = null;
    private pendingMdns: { [endpoint: string]: NmosRegistry } = {};
    // No answer at all within this → DNS is dead or empty-handed, let mDNS in.
    private static readonly DISCOVERY_GATE_MAX_MS = 10000;
    // A PTR answer proves a unicast registry exists; mDNS then waits for its
    // SRV/A up to this hard limit (a DNS that answers slowly, with c-ares
    // retries on every step, took 18 s for one registry in the test).
    private static readonly DISCOVERY_GATE_HARD_MS = 30000;
    // Set by the DNS-SD pass as soon as a PTR lookup returns an instance.
    private dnssdPtrSeen = false;

    /** Start a discovery round: DNS-SD now, mDNS answers held back until it
     *  has finished (or the cap ran out). Used at startup and after a live
     *  registry switch from the Setup page. */
    private runDiscoveryPass(){
        this.discoveryGateOpen = false;
        this.dnssdPtrSeen = false;
        if(this.discoveryGateTimer){ clearTimeout(this.discoveryGateTimer); }
        const started = Date.now();
        const check = () => {
            if(this.discoveryGateOpen) return;
            if(this.dnssdPtrSeen && Date.now() - started < NmosRegistryConnector.DISCOVERY_GATE_HARD_MS){
                this.discoveryGateTimer = setTimeout(check, 1000);
                return;
            }
            this.openDiscoveryGate(this.dnssdPtrSeen
                ? "unicast registry announced but not resolved within " + (NmosRegistryConnector.DISCOVERY_GATE_HARD_MS / 1000) + " s"
                : "no DNS-SD answer within " + (NmosRegistryConnector.DISCOVERY_GATE_MAX_MS / 1000) + " s");
        };
        this.discoveryGateTimer = setTimeout(check, NmosRegistryConnector.DISCOVERY_GATE_MAX_MS);
        this.dnssdQuery().catch(()=>{}).finally(() => this.openDiscoveryGate("DNS-SD pass done"));
    }

    private openDiscoveryGate(why: string){
        if(this.discoveryGateOpen) return;
        this.discoveryGateOpen = true;
        if(this.discoveryGateTimer){ clearTimeout(this.discoveryGateTimer); this.discoveryGateTimer = null; }
        const parked = Object.values(this.pendingMdns);
        this.pendingMdns = {};
        if(parked.length > 0){
            SyncLog.log("verbose", "NMOS Settings", "mDNS gate open (" + why + ") — offering " + parked.length + " parked mDNS registr" + (parked.length === 1 ? "y" : "ies") + ".");
        }
        parked.forEach((r) => this.addRegistry(r));
    }

    private offerMdnsRegistry(registry: NmosRegistry){
        if(!this.discoveryGateOpen){
            this.pendingMdns[registry.ip + ":" + registry.port] = registry;
            return;
        }
        this.addRegistry(registry);
    }

    // Discovery cascade: an operator-entered static IP always wins, unicast
    // DNS-SD beats mDNS. Registries from a lower-ranked source are ignored
    // while a higher-ranked one is connected; a higher-ranked discovery
    // takes over from a lower-ranked connection.
    private static sourceRank(source: string): number {
        return source === "static" ? 3 : source === "dnssd" ? 2 : 1;
    }

    /** Resolve the DNS-SD domains to query: the Setup override if set,
     *  otherwise the system resolver's search list.
     *
     *  /etc/resolv.conf is the normal source, but on a systemd-resolved host
     *  it is the 127.0.0.53 stub — and Docker, which refuses to hand a
     *  loopback resolver into a container, replaces the file with public
     *  nameservers AND DROPS the search list. The host then knows
     *  "search example.tv" (resolvectl domain) while the container sees
     *  nothing. So resolved's own files are read as well: they carry the real
     *  search list and are readable whenever /run/systemd/resolve is mounted
     *  in (or when running outside a container at all).
     *  Nothing found is a clean no-op — mDNS and the static registry stay. */
    private dnssdSearchDomains(): string[] {
        let cfg = "";
        try{ cfg = ("" + (this.settings?.registryDiscovery?.domain || "")).trim().replace(/\.+$/, ""); }catch(e){}
        if(cfg){ return [cfg]; }
        const domains: string[] = [];
        const files = [
            "/etc/resolv.conf",
            "/run/systemd/resolve/resolv.conf",        // resolved's uplink view
            "/run/systemd/resolve/stub-resolv.conf",   // stub, keeps the search list
        ];
        for(const file of files){
            let txt = "";
            try{ txt = fs.readFileSync(file, "utf8"); }catch(e){ continue; }
            for(const line of ("" + txt).split("\n")){
                const m = line.match(/^\s*(search|domain)\s+(.+)$/);
                if(!m) continue;
                for(const d of m[2].trim().split(/\s+/)){
                    const clean = d.trim().replace(/\.+$/, "");
                    if(clean && clean !== "local" && clean !== "." && !domains.includes(clean)){ domains.push(clean); }
                }
            }
        }
        return domains;
    }

    /** Unicast DNS-SD (RFC 6763 over normal DNS): PTR on
     *  _nmos-query._tcp.<domain> for the Query API, and on
     *  _nmos-register._tcp.<domain> (plus the deprecated
     *  _nmos-registration._tcp name) for the Registration API → SRV and TXT
     *  per instance → A record. */
    private dnssdQuery(): Promise<void> {
        // One pass at a time: with the 10 s re-check on mDNS a slow DNS
        // server would otherwise stack overlapping passes. A caller arriving
        // while one runs gets THAT pass — the discovery gate must not open
        // just because a pass was already under way.
        if(this.dnssdInFlight) return this.dnssdInFlight;
        this.lastDnssdRun = Date.now();
        this.dnssdInFlight = this.dnssdQueryOnce().finally(() => { this.dnssdInFlight = null; });
        return this.dnssdInFlight;
    }
    private dnssdInFlight: Promise<void> | null = null;
    private lastDnssdRun = 0;

    private async dnssdQueryOnce() {
        // Resolve + remember the domains BEFORE the enabled check — the
        // Setup page shows them either way ("what would be searched").
        const domains = this.dnssdSearchDomains();
        let domainsChanged = domains.join(",") !== this.lastDnssdDomains.join(",");
        this.lastDnssdDomains = domains;
        // The Setup page shows the searched domains; they can change without
        // any registry event, and updateSyncConnectionState no longer polls.
        if(domainsChanged){ this.updateSyncConnectionState(); }
        try{
            if(this.settings?.registryDiscovery?.unicastDnssd === false) return;
        }catch(e){}
        if(domains.length === 0){
            if(!this.loggedDnssdNoDomain){
                this.loggedDnssdNoDomain = true;
                SyncLog.log("verbose", "NMOS", "Unicast DNS-SD discovery: no DNS search domain found and none configured — relying on mDNS / static registry.");
            }
            return;
        }
        const services: Array<["query" | "register", string]> = [
            ...QUERY_SERVICES.map((svc): ["query", string] => ["query", svc]),
            ...REGISTER_SERVICES.map((svc): ["register", string] => ["register", svc]),
        ];
        for(const domain of domains){
            for(const [kind, svc] of services){
                let instances: string[] = [];
                try{ instances = await dns.promises.resolvePtr(svc + "." + domain); }
                catch(e: any){
                    // NXDOMAIN / no data: not announced here. Any other
                    // failure (timeout, SERVFAIL, refused) says nothing about
                    // the announcement: what was found here stays meanwhile.
                    if(kind === "register" && e?.code !== "ENOTFOUND" && e?.code !== "ENODATA"){
                        this.keepRegistrationApis("dnssd", domain);
                    }
                    continue;
                }
                // The mDNS fallback waits while a Query API is announced but
                // not resolved yet.
                if(kind === "query" && instances.length > 0){ this.dnssdPtrSeen = true; }
                for(const inst of instances){
                    let srvs: dns.SrvRecord[] = [];
                    try{ srvs = await dns.promises.resolveSrv(inst); }
                    catch(e){ continue; }   // instance without SRV — skip
                    let txt: { [k: string]: string } = {};
                    try{ txt = parseTxt((await dns.promises.resolveTxt(inst)).flat()); }
                    catch(e){ /* none: readAnnouncement names what is missing */ }
                    for(const srv of srvs){
                        const target = ("" + srv.name).replace(/\.+$/, "");
                        if(!target || !srv.port) continue;
                        let ip = target;
                        try{
                            const addrs = await dns.promises.resolve4(target);
                            if(addrs.length > 0){ ip = addrs[0]; }
                        }catch(e){ /* keep the hostname — works in the URL too */ }
                        this.announced(kind, inst, ip, srv.port, txt, "dnssd", domain);
                    }
                }
            }
        }
    }

    private addRegistry(registry: NmosRegistry) {
        const rank = NmosRegistryConnector.sourceRank(registry.source);

        // Same endpoint already known → keep the connection, just upgrade
        // the source label when a higher-ranked discovery confirms it.
        for (let i = 0; i < this.nmosRegistryList.length; i++) {
            const el = this.nmosRegistryList[i];
            if (el.ip + ":" + el.port == registry.ip + ":" + registry.port) {
                if (rank > NmosRegistryConnector.sourceRank(el.source)) {
                    this.nmosRegistryList[i] = registry;
                    this.updateSyncConnectionState();
                }
                return;
            }
        }

        let bestRank = 0;
        for (const el of this.nmosRegistryList) {
            bestRank = Math.max(bestRank, NmosRegistryConnector.sourceRank(el.source));
        }
        if (bestRank > 0 && rank < bestRank) {
            // Logged once per registry: mDNS answers every few seconds and
            // the same line used to fill the log with it.
            const key = registry.source + " " + registry.ip + ":" + registry.port;
            if(!this.ignoredRegistries.has(key)){
                this.ignoredRegistries.add(key);
                SyncLog.log("verbose", "NMOS Settings", "Ignoring " + key + " — a higher-priority source is connected.");
            }
            return;
        }
        if (bestRank > 0 && rank > bestRank) {
            SyncLog.log("info", "NMOS Settings", registry.source + " registry " + registry.ip + ":" + registry.port + " outranks the current source — switching.");
            this.disconnectAllRegistries();
        }

        this.nmosRegistryList.push(registry);
        SyncLog.log("info","NMOS Settings","Adding Registry ("+registry.source+"): "+registry.ip + ":"+registry.port );
        this.connectRegistry(registry);

        this.updateSyncConnectionState();
    }
    connectRegistry(registry: NmosRegistry) {
        // TODO: disconnects and reconnects

        const url = "http://" + registry.ip + ":" + registry.port + "";
        this.getSubscription(url, "/nodes");
        this.getSubscription(url, "/devices");
        this.getSubscription(url, "/sources");
        this.getSubscription(url, "/senders");
        this.getSubscription(url, "/receivers");
        this.getSubscription(url, "/flows");
    }

    private ignoredRegistries: Set<string> = new Set();
    private mdnsQueryInterval = null;
    private dnssdQueryInterval: any = null;
    private loggedDnssdNoDomain = false;
    // Domains the last DNS-SD pass would query (override or resolv.conf
    // search list) — shown on the Setup page next to the registry status.
    private lastDnssdDomains: string[] = [];
    private mdnsBrowser: any = null;
    private registryVersionList = ["v1.3","v1.2"];
    private connectVersionList = ["v1.1", "v1.0"];
    private channelmappingVersionList = ["v1.0"];
    private nmosRegistryList: NmosRegistry[] = [];

    // Generation counter for live registry switching. Every WebSocket
    // subscription captures the generation it was started under; lingering
    // reconnect timers (onclose / .catch) bail out when the generation has
    // advanced, so a switch from registry A → B can't be undone by a
    // stale auto-reconnect aiming at A.
    private registryGen = 0;


    // ----- syncNmos coalescing -----
    // The registry can fire dozens of WebSocket grains per second on a busy
    // network, and the raw flow used to call syncNmos.setState() on EVERY
    // one of them. setState deep-clones the entire nmosState and runs a
    // full JSON-patch diff against the previous copy — on a registry with
    // thousands of senders/flows that's milliseconds of CPU per call, burnt
    // even for a no-op version bump. We coalesce: every change schedules a
    // single setState ~80 ms later, so a burst of N grains collapses into
    // one clone+diff+broadcast. The published state is always the latest
    // (we read this.nmosState at flush time, not at schedule time).
    private syncNmosTimer:any = null;
    private scheduleSyncNmos(){
        if(this.syncNmosTimer != null) return;
        this.syncNmosTimer = setTimeout(()=>{
            this.syncNmosTimer = null;
            try{
                // Publish WITHOUT sendersManifestDetail: the raw+parsed SDPs
                // dominated the object's size (multi-MB init per client) and
                // the UI now fetches single SDPs via the getSenderSdp route.
                let pub:any = { ...this.nmosState };
                delete pub.sendersManifestDetail;
                this.syncNmos.setState(pub);
            }catch(e){}
        }, 80);
    }

    updateCrosspointTimer:any = null;
    updateCrosspointLimit = 0;
    updateCrosspoint(){
        if(this.updateCrosspointTimer != null){
            if(this.updateCrosspointLimit < 10){
                this.updateCrosspointLimit++;
            }else{
                return;
            }
        }
        if(this.updateCrosspointTimer != null){
            clearTimeout(this.updateCrosspointTimer);
            this.updateCrosspointTimer = null;
        }
        this.updateCrosspointTimer = setTimeout(()=>{
            this.updateCrosspointLimit = 0;
            this.updateCrosspointTimer = null;
            if(CrosspointAbstraction.instance){
                CrosspointAbstraction.instance.updateFromNmos(this.nmosState);
            }
        },100);
    }

    private nmosState = {
        devices: {},
        sources: {},
        senders: {},
        receivers: {},
        flows: {},
        nodes: {},
        senderActiveData:{},
        // IS-05 /active of the RTP receivers that run without naming their
        // sender in IS-04 (see transport.connectedSenderId); nobody else.
        receiverActiveData:{},
        channelmapping:{},
        sendersManifestDetail :{}
    };
    private connections = {};


    private getSubscription(nmosRegistryUrl: string, resource: string) {
        // Version cascade: subscribe with the newest Query API version (with
        // query.downgrade, so older registrations are included) and fall back
        // to the next one only when the subscription POST fails.
        // Subscribing to ALL versions in parallel (the old behaviour) doubled
        // the websockets and made the registry deliver every event twice.
        this.getVersionSubscription(nmosRegistryUrl, resource, 0);
    }

    /** The oldest IS-04 version we accept (last entry of nmos.registryVersions)
     *  as a query.downgrade target for `version` — or "" when there is none:
     *  same version, or a different major (downgrades never cross a major). */
    private downgradeTarget(version: string): string {
        const minor = (v: string) => { const m = ("" + v).match(/^v(\d+)\.(\d+)$/); return m ? { maj:+m[1], min:+m[2] } : null; };
        const cur = minor(version);
        if(!cur) return "";
        let best = "";
        for(const v of this.registryVersionList){
            const o = minor(v);
            if(o && o.maj === cur.maj && o.min < cur.min && (!best || o.min < (minor(best) as any).min)){ best = v; }
        }
        return best;
    }
    // Registries that refused a downgrade query — subscribed without it.
    private downgradeUnsupported: Set<string> = new Set();

    private getVersionSubscription(nmosRegistryUrl: string, resource: string, versionIndex:number, withDowngrade:boolean = true){
        const version = this.registryVersionList[versionIndex];
        if(!version) return;
        // Capture the generation at subscribe time. If reconnectStaticRegistries
        // is called mid-flight (live switch), this.registryGen advances and the
        // late-arriving response / reconnect timer skips itself.
        const myGen = this.registryGen;
        // A Query API returns ONLY resources registered at its own version
        // (IS-04 "Query Parameters": "By default the Query API MUST only
        // return data matching the API version specified in the request
        // URL"). A device that registers at v1.2 was therefore invisible on
        // our v1.3 subscription. query.downgrade adds the older registrations
        // as they are, while v1.3 resources keep their full v1.3 form — one
        // subscription, everything in it. IS-04 "Upgrade Path" strongly
        // recommends exactly this for Query API clients.
        const downgrade = withDowngrade && !this.downgradeUnsupported.has(nmosRegistryUrl) ? this.downgradeTarget(version) : "";
        axios.post(nmosRegistryUrl + "/x-nmos/query/" + version + "/subscriptions", {
            resource_path: resource,
            params: downgrade ? { "query.downgrade": downgrade } : {},
            persist: false,
            max_update_rate_ms: 50,
        }).then((response: any) => {
            if(myGen !== this.registryGen) return;  // Registry was switched while we were waiting.
            this.logReset = true;
            let subscription = response.data;
            let fullResource = nmosRegistryUrl + "_" + resource + "_" + version;
            // With the cascade there is exactly ONE live subscription per
            // resource — drop entries from another version (left over when a
            // reconnect landed on a different Query API version).
            for(const key of Object.keys(this.connections)){
                if(key.startsWith(nmosRegistryUrl + "_" + resource + "_") && key !== fullResource){
                    try{ if(this.connections[key].pingInterval){ clearInterval(this.connections[key].pingInterval); } }catch(e){}
                    try{ this.connections[key].ws.onmessage = () => {}; }catch(e){}
                    try{ this.connections[key].ws.close(); }catch(e){}
                    delete this.connections[key];
                }
            }
            if (this.connections[fullResource]) {
                this.connections[fullResource].ws.onmessage = (message) => {};
                try{ if(this.connections[fullResource].pingInterval){ clearInterval(this.connections[fullResource].pingInterval); } }catch(e){}
                try{
                    this.connections[fullResource].ws.close();
                }catch(e){}
            }
            let newWs:any = new WebSocket(subscription.ws_href);
            this.connections[fullResource] = {
                version,
                downgrade,
                subscription,
                ws: newWs,
                pingInterval: null,
                pongPending: false,
                lastPongAt: Date.now()
            };

            this.connections[fullResource].ws.error = () => {
                this.connections[fullResource].ws.onmessage = (message) => {};
            };

            this.connections[fullResource].ws.onclose = () => {
                this.connections[fullResource].ws.onmessage = (message) => {};
                try{ if(this.connections[fullResource]?.pingInterval){ clearInterval(this.connections[fullResource].pingInterval); this.connections[fullResource].pingInterval = null; } }catch(e){}

                if(myGen !== this.registryGen){
                    // This close was caused by the live-switch teardown — don't
                    // log scary "closed" lines and don't try to reconnect.
                    return;
                }

                SyncLog.log("error",  "NMOS","Closed subscription to Registry: " + nmosRegistryUrl + ", " + resource + ", " + version );
                setTimeout(()=>{
                    if(myGen !== this.registryGen) return;
                    // Restart the cascade from the newest version — a registry
                    // restart may well have brought a newer Query API along.
                    this.getVersionSubscription(nmosRegistryUrl,resource,0);
                },1000)
                this.updateSyncConnectionState();
            };
            this.connections[fullResource].ws.onopen = () => {
                // A fresh subscription always starts with the registry's full
                // current state. Use that snapshot to reconcile: anything we
                // still hold that is NOT in it is gone — removed while we were
                // disconnected, or dropped by a registry that never sent (or
                // whose) removal grain we missed. Without this such resources
                // stay "online" in the crosspoint forever.
                this.startRegistryResync(fullResource, resource, nmosRegistryUrl);
                this.updateSyncConnectionState();
            };

            // Native RFC 6455 pong frame — emitted by the `ws` library when
            // the NMOS query API answers our heartbeat. Clearing pongPending
            // tells the liveness timer the connection is alive.
            newWs.on("pong", () => {
                let conn:any = this.connections[fullResource];
                if(!conn) return;
                conn.pongPending = false;
                conn.lastPongAt  = Date.now();
            });

            // Heartbeat. Without this, an idle subscription that gets dropped
            // by a stateful firewall / NAT between server and registry sits
            // silently forever — no onclose, no reconnect, the UI shows
            // stale devices. We send a native ping every 15 s; if no pong
            // comes back within 30 s we terminate() so onclose fires and
            // the standard reconnect path takes over.
            const pingMs   = 15000;
            const pongMs   = 30000;
            this.connections[fullResource].pingInterval = setInterval(() => {
                let conn:any = this.connections[fullResource];
                if(!conn) return;
                if(myGen !== this.registryGen) return;
                try{
                    if(conn.ws.readyState !== conn.ws.OPEN) return;
                    if(conn.pongPending && (Date.now() - conn.lastPongAt) > pongMs){
                        SyncLog.log("warn", "NMOS", "Pong timeout on subscription " + resource + " (" + nmosRegistryUrl + ") — terminating for reconnect.");
                        try{ conn.ws.terminate(); }catch(e){}
                        return;
                    }
                    conn.pongPending = true;
                    conn.ws.ping();
                }catch(e){}
            }, pingMs);

            this.connections[fullResource].ws.onmessage = (message) => {
                if(myGen !== this.registryGen) return;
                let parsed:any = JSON.parse(message.data);
                this.collectRegistryResync(fullResource, parsed);
                this.updateState(parsed,version,nmosRegistryUrl);
            };

            SyncLog.log("info",  "NMOS","Subscribed to Registry: " + nmosRegistryUrl + ", " + resource + ", " + version + (downgrade ? " (+ down to " + downgrade + ")" : ""));
        }).catch((error) => {
            if(myGen !== this.registryGen) return;  // Switched registries while the POST was failing.
            // A Query API without downgrade support answers 501 (IS-04 says
            // so), some answer 400. Only THAT means "no downgrade" — a
            // registry that is simply unreachable goes the normal way below.
            const status = error?.response?.status;
            if(downgrade && (status === 501 || status === 400)){
                if(!this.downgradeUnsupported.has(nmosRegistryUrl)){
                    this.downgradeUnsupported.add(nmosRegistryUrl);
                    SyncLog.log("warning", "NMOS", "Registry " + nmosRegistryUrl + " refused query.downgrade=" + downgrade + " (HTTP " + status +
                        ") — subscribing without it. Devices that register at an IS-04 version older than " + version + " stay invisible with this registry.");
                }
                this.getVersionSubscription(nmosRegistryUrl, resource, versionIndex, false);
                return;
            }
            if(versionIndex + 1 < this.registryVersionList.length){
                // The registry may simply not offer this Query API version —
                // fall through to the next one right away.
                this.getVersionSubscription(nmosRegistryUrl, resource, versionIndex + 1);
                return;
            }
            	setTimeout(()=>{
                    if(myGen !== this.registryGen) return;
                    this.getVersionSubscription(nmosRegistryUrl,resource,0);
                },20000)
                if(this.logReset){
                    this.logReset = false;
                    SyncLog.log("error",  "NMOS","Error While creating NMOS Subscription on Registry: " + nmosRegistryUrl + ", " + resource + ", " + version, {message:error.message});
                }
        });
    }


    /**
     * Tear down every active WebSocket subscription, drop the registry list
     * and wipe the cached NMOS state. Used by reconnectStaticRegistries() to
     * cleanly switch to a new query API URL without restarting the process.
     *
     * Reconnect timers from this generation are made no-ops by bumping
     * `this.registryGen` (every WS handler captured the value at subscribe
     * time and bails out when it no longer matches).
     */
    private disconnectAllRegistries(){
        this.registryGen++;
        for(let key of Object.keys(this.connections)){
            let conn:any = this.connections[key];
            try{ if(conn.pingInterval){ clearInterval(conn.pingInterval); conn.pingInterval = null; } }catch(e){}
            try{
                conn.ws.onmessage = () => {};
                conn.ws.onclose   = () => {};
                conn.ws.onerror   = () => {};
            }catch(e){}
            try{ conn.ws.close(); }catch(e){}
        }
        this.connections = {};
        this.nmosRegistryList = [];
        this.ignoredRegistries.clear();
        this.downgradeUnsupported.clear();
        // Reset the in-memory NMOS state so the UI doesn't see stale devices
        // from the previous registry. setState emits a JSON-patch reset to
        // every subscribed client.
        this.nmosState = {
            devices: {}, sources: {}, senders: {}, receivers: {},
            flows: {}, nodes: {}, senderActiveData: {}, receiverActiveData: {}, channelmapping: {},
            sendersManifestDetail: {}
        };
        // What was seen or patched under the previous registry, and reads
        // still in flight to it, no longer count.
        this.mxlSenders.clear();
        this.mxlRepatched.clear();
        this.mxlRetry.clear();
        this.mxlPendingFrom.clear();
        this.senderActiveOrder.clear();
        // Cancel any pending coalesced sync and push the empty state right
        // away so the UI clears immediately on a registry switch.
        if(this.syncNmosTimer != null){ clearTimeout(this.syncNmosTimer); this.syncNmosTimer = null; }
        this.syncNmos.setState(this.nmosState);
        this.updateSyncConnectionState();
    }


    /**
     * Hot-apply a change to settings.staticNmosRegistries: tear down all
     * existing query-API subscriptions, then re-subscribe to whatever the
     * settings now point at. Used by the Setup page so the operator never
     * has to restart the server to switch between registries.
     */
    public reconnectStaticRegistries(){
        SyncLog.log("info", "NMOS", "Live-switching NMOS registry — tearing down existing subscriptions.");
        this.disconnectAllRegistries();
        try{
            if(Array.isArray(this.settings.staticNmosRegistries)){
                this.settings.staticNmosRegistries.forEach((staticRegistry:any) => {
                    if(!staticRegistry || !staticRegistry.ip || !staticRegistry.port) return;
                    try {
                        let registry: NmosRegistry = {
                            ip: staticRegistry.ip,
                            port: staticRegistry.port,
                            priority: staticRegistry.priority,
                            source: "static",
                            domain: staticRegistry.domain,
                        };
                        this.addRegistry(registry);
                        SyncLog.log("info", "NMOS Settings", "Re-adding Static Registry: " + JSON.stringify(staticRegistry));
                    } catch (e) {
                        SyncLog.log("error", "NMOS Settings", "Can not add Static Registry: " + JSON.stringify(staticRegistry));
                    }
                });
            }
        }catch(e){}
        // Force a crosspoint rebuild so the UI clears any device cards that
        // were built from the old registry's state.
        this.updateCrosspoint();

        // With no static registry configured the discovery cascade repopulates
        // the list — re-query right away instead of waiting for the next tick
        // (up to 60s for DNS-SD, 20s for mDNS).
        setTimeout(() => {
            this.runDiscoveryPass();
            this.mdnsQuery();
        }, 250);
    }

    private versionIsPrefered(oldVersion:string, newVersion:string, registry=true){
        let list = this.registryVersionList;
        if(!registry){
            list = this.connectVersionList
        }
        let newIndex = list.indexOf(newVersion);
        let oldIndex = list.indexOf(oldVersion)
        // Not a registry version: read peer-to-peer. A registry replaces it.
        if(oldIndex < 0){
            return true;
        }
        if(newIndex <= oldIndex){
            return true;
        }
        return false;

    }

    // ----- Registry re-sync -----
    // Everything the registry still has arrives right after a subscription
    // opens. We collect those ids for a short window and then drop whatever we
    // hold that did not show up: resources that disappeared while we were
    // disconnected produce no removal grain, so nothing else would ever clear
    // them and the crosspoint would keep showing them as online.
    private static RESYNC_WINDOW_MS = 4000;
    private startRegistryResync(fullResource:string, resource:string, registryUrl:string){
        let conn:any = this.connections[fullResource];
        if(!conn) return;
        try{ if(conn.resyncTimer){ clearTimeout(conn.resyncTimer); } }catch(e){}
        conn.resyncIds = new Set<string>();
        conn.resyncTimer = setTimeout(()=>{
            this.finishRegistryResync(fullResource, resource, registryUrl);
        }, NmosRegistryConnector.RESYNC_WINDOW_MS);
    }
    private collectRegistryResync(fullResource:string, message:any){
        let conn:any = this.connections[fullResource];
        if(!conn || !conn.resyncIds) return;
        try{
            message.grain.data.forEach((g:any)=>{
                if(typeof g.path === "string" && g.hasOwnProperty("post")){ conn.resyncIds.add(g.path); }
            });
        }catch(e){}
    }
    private finishRegistryResync(fullResource:string, resource:string, registryUrl:string){
        let conn:any = this.connections[fullResource];
        if(!conn || !conn.resyncIds) return;
        const seen:Set<string> = conn.resyncIds;
        conn.resyncIds  = null;
        conn.resyncTimer = null;

        const type = resource.replace(/^\//, "");
        if(!this.nmosState[type]) return;
        // With a single registry an entry that carries no source stamp is ours
        // too (it predates this build). With several registries connected we
        // only ever touch what we know came from THIS one.
        const soleRegistry = this.nmosRegistryList.length <= 1;
        let removed:string[] = [];
        for(const id of Object.keys(this.nmosState[type])){
            if(seen.has(id)) continue;
            const src = this.nmosState[type][id]?.["_sourceRegistry"];
            // Read peer-to-peer before this registry was connected: kept
            // until now, dropped when the registry does not have it.
            const p2pLeftover = typeof src === "string" && src.startsWith("p2p:") && !this.p2p?.active;
            if(src === registryUrl || (!src && soleRegistry) || p2pLeftover){
                delete this.nmosState[type][id];
                if(type === "devices"){ delete this.nmosState.channelmapping[id]; }
                removed.push(id);
            }
        }
        if(removed.length > 0){
            SyncLog.log("info", "NMOS", "Re-sync with " + registryUrl + ": dropped " + removed.length + " " + type +
                " the registry no longer has.", { ids: removed.slice(0, 20) });
            if(type === "receivers"){
                removed.forEach((id)=>{ delete this.nmosState.receiverActiveData[id]; this.receiverLegs.delete(id); this.mxlRepatched.delete(id); this.mxlRetry.delete(id); });
            }
            if(type === "senders"){
                removed.forEach((id)=>{ this.mxlSenders.delete(id); this.mxlPendingFrom.delete(id); this.senderActiveOrder.forget(id); });
            }
            this.scheduleSyncNmos();
            // Same follow-up as a removal grain: without this the crosspoint
            // keeps its last availability verdict and the entries stay green.
            this.updateCrosspoint();
        }
    }

    // A new resource rarely comes alone, so the rebuild waits for the rest of
    // the registration. Only a new resource waits: a change to a known one, say
    // a receiver that just switched, is not held back by another device
    // registering.
    private newItemSettle = new SettleTimer(() => this.updateCrosspoint(), 1000, 3000);

    // Per device and API, the href that answered last (see deviceEndpoints).
    private endpoints = new EndpointMemory();

    /**
     * Runs `request` on the hrefs a device advertises for one API (IS-05,
     * IS-08, IS-13), the one that answered last first, and moves on to the
     * next only while an href cannot be reached. Logs once when one is skipped.
     */
    private viaDevice<T>(api:string, ownerId:string, hrefs:string[], request:(href:string)=>Promise<T>): Promise<T> {
        return tryEndpoints(this.endpoints, api + " " + ownerId, hrefs, request, (message)=>{
            const st:any = this.nmosState;
            const name = st?.devices?.[ownerId]?.label || st?.nodes?.[ownerId]?.label || ownerId;
            SyncLog.log("info", "NMOS", api + " of " + name + ": " + message);
        });
    }

    /** The IS-05 hrefs of a device, newest version only. */
    private is05Hrefs(device:any): string[] {
        return selectControlHrefs(device?.controls).map((h)=>h.href);
    }
    private updateState(message: any, version:string, registryUrl:string = "") {
        //console.log("updates from registry: " + message.type)
        let newItem = false;
        let type = "";
        let changes = false;
        let changesConnect = false;
        try {
            type = (message.grain.topic as string).split("/").join("");
        } catch (e) {}
        //console.log("updates from registry: " +  (message.grain.topic as string) + " > " + type)
        if (this.nmosState[type]) {
            //console.log(JSON.stringify(message,null, 2))
            message.grain.data.forEach((g: any) => {
                if (g.hasOwnProperty("path") && typeof g.path == "string") {
                    if (g.hasOwnProperty("post")) {
                        // add or update element
                        if (typeof g.post == "object") {
                            if(this.nmosState[type][g.path] && !this.versionIsPrefered(this.nmosState[type][g.path]["_sourceVersion"], version)){
                                // do not update
                            }else{
                                let postData = g.post;
                                NmosRegistryConnector.modifierCallbackList[type].forEach((f)=>{
                                    postData = f(g.path, postData);
                                })
                                const isNew = !this.nmosState[type].hasOwnProperty(g.path);
                                if(isNew){
                                    newItem = true;
                                }

                                postData["_sourceVersion"] = version;
                                if(registryUrl){ postData["_sourceRegistry"] = registryUrl; }

                                NmosRegistryConnector.hookCallbackList[type].forEach((f)=>{
                                    f(g.path, postData);
                                })

                                // This item changed at all, its version included.
                                let itemChanged = isNew;
                                if(!isNew){
                                    let diff = jsonpatch.compare(this.nmosState[type][g.path], postData);
                                    itemChanged = diff.length > 0;
                                    if(diff.length == 0){
                                        // nothing
                                    }else if(diff.length == 1 &&  diff[0].op == "replace" && diff[0].path == "/version"){
                                        // nothing... relevant
                                    }else if(diff.length == 2 && diff[1].op == "replace" && diff[1].path == "/subscription/sender_id" ){
                                        changesConnect = true;
                                        // TODO, isolate changes 
                                        changes = true;
                                    }else{
                                        changes = true;
                                    }
                                    
                                }

                                this.nmosState[type][g.path] = postData;

                                // IS-08 notifies nothing: a device's Channel
                                // Map is read when it appears or changes in
                                // the registry, a new version alone included.
                                // Per item: `changes` covers the whole batch.
                                if(itemChanged && type == "devices"){
                                    this.readChannelMap(g.path);
                                }

                            }

                        }
                    } else {
                        // Remove element. NO version guard here: the cascade
                        // keeps exactly ONE live subscription per resource, and
                        // after a reconnect it may sit on a different Query API
                        // version than the one that added the entry. Requiring a
                        // match meant such removals were dropped on the floor and
                        // the resource stayed "online" in the crosspoint forever.
                        try {
                            if(this.nmosState[type][g.path]){
                                delete this.nmosState[type][g.path];
                                if(type === "devices"){ delete this.nmosState.channelmapping[g.path]; }
                                changes = true;
                            }
                        } catch (e) {}
                    }
                }
            });
        }
        // TODO
        //fs.writeFileSync("./state/devnmosstate/devnmosstate.json", JSON.stringify(this.nmosState));
        this.scheduleSyncNmos();
        if(newItem){
            this.newItemSettle.touch();
        }
        if(changes){
            this.updateCrosspoint();
        }

        
                message.grain.data.forEach((g: any) => {


                    if (type == "senders" || type == "flows") {
                        // One fetch per resource, coalesced. Every grain used
                        // to schedule TWO manifest fetches (200ms + a blind
                        // 5s repeat) with no dedup, so a registry restart or
                        // bulk re-registration hit every device with 2×N HTTP
                        // GETs. The 5s repeat exists because some devices
                        // publish a real SDP only shortly after registering —
                        // it is now conditional: it only runs when the first
                        // fetch produced no usable media section.
                        this.scheduleManifestFetch(type, g);
                    }

                    if(type == "senders"){
                        setTimeout(()=>{
                            this.getSenderActive(type, g);
                        },100);
                    }
                    if(type == "receivers"){
                        this.scheduleReceiverActive(g);
                    }
                    if(type == "devices" && g.hasOwnProperty("post")){
                        // A receiver grain can arrive before its device's:
                        // its /active could not be read then, so try now.
                        for(const [rid, r] of Object.entries(this.nmosState.receivers) as any){
                            if(r && r.device_id === g.path && receiverActiveRead(r)){
                                this.scheduleReceiverActive({path:rid, post:r});
                            }
                        }
                    }
                });


        

    }

    // IS-08 reads in flight per device; a trigger meanwhile reads once more.
    private channelMapReading: Map<string, boolean> = new Map();

    /**
     * IS-08: read a device's Channel Mapping API (/io and /map/active) and keep
     * the answers as they came, under the device id in nmosState.channelmapping.
     * The crosspoint turns them into the Channel Map on the Details page.
     * IS-08 v1.0 notifies nothing, so this runs when the device appears or
     * changes in the registry and when the Details page asks, never on a timer.
     * A failed read keeps the last map and says why.
     */
    async readChannelMap(deviceId:string): Promise<void>{
        if(this.channelMapReading.has(deviceId)){
            this.channelMapReading.set(deviceId, true);
            return;
        }
        this.channelMapReading.set(deviceId, false);
        try{
            const device:any = this.nmosState.devices?.[deviceId];
            const hrefs = channelMapHrefs(device?.controls);
            if(hrefs.length == 0){
                if(this.nmosState.channelmapping[deviceId]){
                    delete this.nmosState.channelmapping[deviceId];
                    this.scheduleSyncNmos();
                    this.updateCrosspoint();
                }
                return;
            }
            let entry:any;
            try{
                let used = "";
                const r = await this.viaDevice("IS-08", deviceId, hrefs, async (href)=>{
                    used = href;
                    const io = await axios.get(joinHref(href, "io"), deviceRequest(10000));
                    const active = await axios.get(joinHref(href, "map/active"), deviceRequest(10000));
                    return { io: io.data, active: active.data };
                });
                entry = { href: used, io: r.io, active: r.active, readAt: Date.now(), error: "" };
            }catch(e:any){
                const why = allUnreachable(e) ? "Channel Mapping API unreachable"
                    : "Channel Mapping API " + failedBecause(e?.response?.status, e?.response?.data, e?.code);
                SyncLog.log("warn", "NMOS", "IS-08 of " + (device?.label || deviceId) + ": " + why, { hrefs, tried: e?.tried });
                entry = { ...(this.nmosState.channelmapping[deviceId] || {}), readAt: Date.now(), error: why };
            }
            // Gone from the registry while we read: nothing to keep.
            if(!this.nmosState.devices?.[deviceId]) return;
            this.nmosState.channelmapping[deviceId] = entry;
            this.scheduleSyncNmos();
            this.updateCrosspoint();
        }finally{
            const again = this.channelMapReading.get(deviceId) === true;
            this.channelMapReading.delete(deviceId);
            if(again){ this.readChannelMap(deviceId); }
        }
    }



    /**
     * IS-08: one immediate activation (POST /map/activations) with the
     * channels that change. A refusal carries the device's own text
     * ({code, error, debug}). The map is read again afterwards whatever the
     * outcome: IS-08 has no notifications, and /map/active reflects a
     * completed activation.
     */
    async activateChannelMap(deviceId:string, action:any): Promise<void>{
        const device:any = this.nmosState.devices?.[deviceId];
        const hrefs = channelMapHrefs(device?.controls);
        if(hrefs.length == 0){ throw new Error("This device does not offer IS-08 Channel Mapping."); }
        const body = activationBody(action);
        const name = device?.label || deviceId;
        let href = "";
        try{
            const r:any = await this.viaDevice("IS-08", deviceId, hrefs, (base)=>{
                href = joinHref(base, "map/activations");
                return axios.post(href, body, deviceRequest(10000));
            });
            SyncLog.log("success", "IS-08", "Channel Map of " + name + " switched", { href, data: body, status: r?.status, response: r?.data });
        }catch(e:any){
            const text = deviceErrorText(e?.response?.data);
            const msg = allUnreachable(e) ? "Channel Mapping API unreachable"
                : "The device refused the Channel Map" + (e?.response?.status ? " (" + e.response.status + ")" : "") + ": " + (text || e?.message || e);
            SyncLog.log("error", "IS-08", msg + " — " + name, { href, data: body, status: e?.response?.status, error: e?.response?.data });
            throw new Error(msg);
        }finally{
            this.readChannelMap(deviceId).catch(()=>{});
        }
    }

    // Pending manifest fetches keyed by sender id — collapses the burst of
    // grains a registry restart produces into one fetch per sender.
    private manifestFetchTimers: Map<string, any> = new Map();

    /** Debounced manifest fetch. Retries ONCE after 5s when the first fetch
     *  left no usable SDP (some devices publish theirs a moment after
     *  registering); a successful fetch schedules nothing. */
    scheduleManifestFetch(type:string, g:any, delay = 200, retry = true){
        let key = "";
        try{
            key = (type == "flows") ? ("" + (g?.post?.source_id ?? g?.path)) : ("" + g?.path);
        }catch(e){ key = "" + (g && g.path); }
        if(!key || key === "undefined"){ return; }

        let existing = this.manifestFetchTimers.get(key);
        if(existing){ clearTimeout(existing); }

        this.manifestFetchTimers.set(key, setTimeout(()=>{
            this.manifestFetchTimers.delete(key);
            this.getSenderManifestData(type, g);
            if(retry){
                setTimeout(()=>{
                    let sdp:any = null;
                    try{ sdp = this.nmosState["sendersManifestDetail"][key]; }catch(e){}
                    let usable = !!(sdp && Array.isArray(sdp.media) && sdp.media.length > 0);
                    if(!usable){
                        this.scheduleManifestFetch(type, g, 0, false);
                    }
                }, 5000);
            }
        }, delay));
    }

    getSenderManifestData(type:string, g:any){
        if (g.hasOwnProperty("path") && typeof g.path == "string") {
            if (g.hasOwnProperty("post")) {
                // add or update element
                if (typeof g.post == "object") {

                    let manifest_href = "";
                    let active = false;
                    let senderId = "";
                    let label = "";

                    let source:any = null;
                    try{

                        if (type == "senders") {
                            source = g.post;
                            senderId = g.path;
                        }
                        if (type == "flows") {
                            source = this.nmosState.senders[g.post.source_id];
                            senderId = g.post.source_id;
                        }

                    
                        if(source && source.hasOwnProperty("manifest_href")){
                            manifest_href = source.manifest_href;
                            active = source.subscription?.active;
                            senderId = g.path;
                            label = g.post.label
                        }
                        
                    }catch(e){}

                    
                    // We previously only fetched the manifest while the sender's
                    // subscription was active. Most ST 2110 senders expose the SDP
                    // unconditionally (it describes the staged transport), so we
                    // try regardless. If the device 404s we log a debug warning
                    // and move on - the catch handler stays untouched.
                    let _activeUnused = active; // kept for backwards compatibility
                    if (manifest_href && senderId) {
                        axios.get(g.post.manifest_href).then(response => {
                            if(response.data.length > 10){
                                // TODO Check for BAD SDP Files, is this already enough, more than 10 chars and more than 0 flows
                                let sdp = sdpTransform.parse(response.data);
                                sdp["_RAWSDP"] = response.data;
                                if(sdp.media.length == 0){
                                    // Some devices (e.g. Merging Anubis) reply with
                                    // a session-only SDP — header lines but no `m=`
                                    // media section — while the sender is inactive.
                                    // That's expected, not a bug. Only flag the
                                    // warning when the sender is actually active.
                                    let inactive = false;
                                    try{
                                        let s:any = this.nmosState.senders?.[senderId];
                                        if(s && s.subscription){
                                            inactive = !s.subscription.active;
                                        }
                                    }catch(e){}
                                    if(!inactive){
                                        SyncLog.log("warn", "NMOS", "Got BAD SDP File for Flow: " + label + " ( ID: " + senderId +" )")
                                    }
                                    try{
                                        // TODO Test
                                        delete this.nmosState["sendersManifestDetail"][senderId];
                                        this.scheduleSyncNmos();
                                    }catch(e){}
                                }else{
                                    if(this.nmosState["sendersManifestDetail"][senderId] && this.nmosState["sendersManifestDetail"][senderId]._RAWSDP && this.nmosState["sendersManifestDetail"][senderId]._RAWSDP.length > 10 ){
                                        if(this.nmosState["sendersManifestDetail"][senderId]._RAWSDP != sdp["_RAWSDP"]){
                                            this.reconnectOnChanges(senderId);
                                        }
                                    }
                                    this.nmosState["sendersManifestDetail"][senderId] = sdp;
                                    this.scheduleSyncNmos();
                                    this.updateCrosspoint();
                                }
                            }else{
                                // Same suppression as above: inactive senders
                                // legitimately return tiny / empty manifests.
                                let inactive = false;
                                try{
                                    let s:any = this.nmosState.senders?.[senderId];
                                    if(s && s.subscription){
                                        inactive = !s.subscription.active;
                                    }
                                }catch(e){}
                                if(!inactive){
                                    SyncLog.log("warn", "NMOS", "Got BAD SDP File for Flow: " + label + " ( ID: " + senderId +" )")
                                }
                                try{
                                    // TODO Test
                                    delete this.nmosState["sendersManifestDetail"][senderId];
                                }catch(e){}
                            }
                        }).catch(e=>{
                            // IS-05 lets a sender that is switched off answer
                            // 404 here (/transportfile), so only a running
                            // one without an SDP is worth a warning.
                            if(this.nmosState.senders?.[senderId]?.subscription?.active === false) return;
                            SyncLog.log("warn", "NMOS", "Can not get SDP File for Flow: " + label + " ( ID: " + senderId +" ) " +
                                failedBecause(e?.response?.status, e?.response?.data, e?.code || e?.message));
                        });
                    }
                }
            } else {
                if (type == "senders") {
                    // remove element
                    try {
                        delete this.nmosState["sendersManifestDetail"][g.path];
                        this.scheduleSyncNmos();
                        this.updateCrosspoint();
                    } catch (e) {}
                    
                }
            }
        }
    }


    async getSenderActive(type:string, g:any){
        if (g.hasOwnProperty("path") && typeof g.path == "string") {
            if (g.hasOwnProperty("post")) {
                // add or update element
                if (typeof g.post == "object") {

                    let hrefs:string[] = [];
                    let senderId = "";
                    let sender = null;
                    let device = null;


                    try{
                        senderId = g.path;
                        sender = g.post;
                        device = this.nmosState.devices[sender.device_id];
                        // The newest IS-05 version the device offers (v1.1
                        // only, as QSC Core does, included), every href of it.
                        hrefs = this.is05Hrefs(device);
                    }catch(e){}

                    if(hrefs.length == 0){
                        SyncLog.log("warn", "NMOS", "Can not get active configuration of sender, no controls available.")
                    }

                    let gotData = false;
                    let seq = this.senderActiveOrder.begin(senderId);
                    if(hrefs.length > 0){
                        try{
                            let response:any = await this.viaDevice("IS-05", sender.device_id, hrefs,
                                (href)=>axios.get(joinHref(href, "single/senders/"+senderId+"/active/"), deviceRequest(10000)));
                            // An older read answering after a newer one would
                            // put back a flow the sender has left, and
                            // followMxlSender would point its receivers back
                            // at it. Answering before, it counts: the newer
                            // read may still fail.
                            if(!this.senderActiveOrder.take(senderId, seq)){ return; }
                            this.nmosState.senderActiveData[senderId] = response.data;
                            gotData = true;
                            if(sender && sender.transport == TRANSPORT_MXL){
                                this.followMxlSender(senderId, response.data, sender.flow_id ?? null);
                            }
                        }catch(e:any){
                            SyncLog.log("warn", "NMOS", "Can not get active configuration of sender:",{error: e?.message, hrefs: e?.tried || hrefs});
                        }
                    }

                    // Always publish the new state so the UI sees changes even
                    // for inactive senders (e.g. after setFlowMulticast).
                    this.scheduleSyncNmos();
                    this.updateCrosspoint();
                    if(!gotData){
                        // no-op: kept for clarity
                    }

                    // ----- Multicast Lease Manager: ensure + reconcile -----
                    // Runs only when auto-allocation is enabled and we received
                    // up-to-date active data. The manager allocates a pair if
                    // the sender doesn't have one yet, then forces the
                    // configured addresses if reality drifts from the lease.
                    if(gotData){
                        try{
                            this.reconcileSenderWithLease(senderId);
                        }catch(e:any){
                            SyncLog.log("warn", "Multicast Lease", "Reconcile failed for " + senderId + ": " + e.message);
                        }
                    }
                }
            } else {
                if (type == "senders") {
                    // remove element
                    try {
                        delete this.nmosState.senderActiveData[g.path];
                        this.mxlSenders.delete(g.path);
                        this.mxlPendingFrom.delete(g.path);
                        this.senderActiveOrder.forget(g.path);
                        this.scheduleSyncNmos();
                        this.updateCrosspoint();
                    } catch (e) {}
                    
                }
            }
        }
    }

    // Order of the /active reads per sender, see mxlFollow.ReadOrder.
    private senderActiveOrder = new ReadOrder();
    // What was last seen of each MXL sender, see mxlFollow.mxlSenderStep.
    private mxlSenders: Map<string, MxlSenderSeen> = new Map();
    // mxlRepatchKey of the last re-patch per MXL receiver id.
    private mxlRepatched: Map<string, string> = new Map();
    // Backoff per MXL receiver whose re-patch was released, see mxlSettleClaim.
    private mxlRetry: MxlRetry = new Map();
    // Per MXL sender, the flow it left whose unnamed followers are still to
    // be moved, see mxlFollow.mxlPendingFollow.
    private mxlPendingFrom: Map<string, MxlEndpoint> = new Map();

    /**
     * Keep the MXL receivers taking a sender on the flow it writes. The sender
     * can move to another flow while it runs, and a receiver left on the old
     * one reads a flow nobody writes any more. Not gated by
     * reconnectReceiversOnSenderChange: see mxlFollow.ts.
     */
    private followMxlSender(senderId:string, active:any, nmosFlowId:string|null){
        let step = mxlSenderStep(this.mxlSenders.get(senderId) || null, resolvedMxlEndpoint(active), nmosFlowId);
        this.mxlSenders.set(senderId, step.seen);
        if(step.action === "reread"){
            setTimeout(()=>{
                let sender = this.nmosState.senders[senderId];
                if(sender){ this.getSenderActive("senders", {path:senderId, post:sender}); }
            }, 2000);
        }
        let from = step.action === "follow" ? step.from : null;
        if(from){
            SyncLog.log("info", "NMOS", "MXL sender " + senderId + " moved from flow " + from.flowId + " to " + step.seen.endpoint.flowId + ".",
                {senderId, from, to:step.seen.endpoint});
        }
        this.followPendingMxl(senderId, from);
    }

    /**
     * repointMxlReceivers for `senderId`, with the unnamed followers of the
     * flow it just left (`stepFrom`) or of the one kept from an earlier move
     * whose followers have not all moved yet (mxlPendingFollow).
     */
    private followPendingMxl(senderId:string, stepFrom:MxlEndpoint|null = null){
        let pending = mxlPendingFollow(senderId, this.mxlPendingFrom.get(senderId) || null, stepFrom,
            this.nmosState.receivers, this.nmosState.receiverActiveData, this.nmosState.senders, this.nmosState.senderActiveData);
        if(pending.from){ this.mxlPendingFrom.set(senderId, pending.from); }
        else{ this.mxlPendingFrom.delete(senderId); }
        this.repointMxlReceivers(senderId, pending.unnamed, pending.from);
    }

    /**
     * Point at the flow `senderId` writes now every MXL receiver taking it by
     * name but reading another (mxlReceiversOffFlow), plus `unnamed`, which
     * read `from`, the flow the sender has just left. Runs on every /active
     * read of the sender or of such a receiver.
     */
    private repointMxlReceivers(senderId:string, unnamed:string[] = [], from:MxlEndpoint|null = null){
        let endpoint = resolvedMxlEndpoint(this.nmosState.senderActiveData[senderId]);
        if(!endpoint){ return; }
        let ids = mxlRepatchTargets(senderId, endpoint, this.nmosState.receivers, this.nmosState.receiverActiveData, this.mxlRepatched, unnamed,
            this.mxlRetry, Date.now());
        if(ids.length == 0){ return; }
        this.sendMxlRepatch(senderId, ids, mxlRepatchKey(senderId, endpoint), from).catch(()=>{});
    }

    /**
     * Re-patch `receiverIds`, claimed under `key` by mxlRepatchTargets, and
     * settle each claim (mxlSettleClaim).
     */
    private async sendMxlRepatch(senderId:string, receiverIds:string[], key:string, from:MxlEndpoint|null){
        // Read /active again rather than use the stored one, so a move in
        // the meantime is not undone.
        let info = await this.connectionGetSenderInfo(senderId);
        if(info.error == "" && !info.mxlEnabled){ info.error = "sender is switched off"; }
        if(info.error != ""){
            SyncLog.log("warn", "NMOS", "MXL receivers of sender " + senderId + " left as they are: " + info.error, {receivers:receiverIds});
            for(let receiverId of receiverIds){ mxlSettleClaim(this.mxlRepatched, receiverId, key, "skipped", key, this.mxlRetry, Date.now()); }
            return;
        }
        let sentKey = mxlRepatchKey(senderId, info.mxl);
        for(let receiverId of receiverIds){
            // The stored /active can be stale: an operator may have switched
            // the receiver off or routed it elsewhere since it was chosen.
            let active = await this.readReceiverActiveNow(receiverId);
            if(!mxlRepatchEligible(senderId, info.mxl, this.nmosState.receivers[receiverId], active, from,
                this.nmosState.senders, this.nmosState.senderActiveData)){
                mxlSettleClaim(this.mxlRepatched, receiverId, key, "skipped", key, this.mxlRetry, Date.now());
                continue;
            }
            try{
                await this.makeConnection(receiverId, info);
                mxlSettleClaim(this.mxlRepatched, receiverId, key, "patched", sentKey, this.mxlRetry, Date.now());
                SyncLog.log("success", "NMOS", "Pointed MXL receiver " + receiverId + " at flow " + info.mxl.flowId + " of sender " + senderId);
            }catch(e:any){
                mxlSettleClaim(this.mxlRepatched, receiverId, key, {error:e}, sentKey, this.mxlRetry, Date.now());
                SyncLog.log("warn", "NMOS", "Could not point MXL receiver " + receiverId + " at the flow of sender " + senderId + ": " + (e?.message || e));
            }
        }
    }

    /**
     * Read a receiver's /active now and keep it, as getReceiverActive does.
     * null when it cannot be read.
     */
    private async readReceiverActiveNow(receiverId:string):Promise<any>{
        let seq = (this.receiverActiveSeq.get(receiverId) || 0) + 1;
        this.receiverActiveSeq.set(receiverId, seq);
        let hrefs:string[] = [];
        let deviceId = "";
        try{
            let receiver:any = this.nmosState.receivers[receiverId];
            deviceId = receiver.device_id;
            hrefs = this.is05Hrefs(this.nmosState.devices[deviceId]);
        }catch(e){}
        if(hrefs.length == 0){ return null; }
        let response:any;
        try{
            response = await this.viaDevice("IS-05", deviceId, hrefs,
                (href)=>axios.get(joinHref(href, "single/receivers/" + receiverId + "/active"), deviceRequest(10000)));
        }catch(e){
            return null;
        }
        if(this.receiverActiveSeq.get(receiverId) === seq && receiverActiveRead(this.nmosState.receivers[receiverId])){
            if(receiverActiveChanged(this.nmosState.receiverActiveData[receiverId], response.data)){
                this.nmosState.receiverActiveData[receiverId] = response.data;
                this.updateCrosspoint();
            }
        }
        return response.data;
    }

    // Pending receiver /active reads keyed by receiver id, coalesced like the
    // manifest fetches.
    private receiverActiveTimers: Map<string, any> = new Map();
    // Latest request per receiver: an older answer arriving late is dropped.
    private receiverActiveSeq: Map<string, number> = new Map();
    private receiverActiveRefresh:any = null;

    /**
     * Keep receiverActiveData in step with one receiver grain. Only
     * receiverActiveRead ones are read: a running RTP receiver whose IS-04
     * subscription names no sender, and a running MXL receiver, whose flow
     * only /active tells. For every other
     * receiver the registry already says what it takes, and reading /active
     * for all of them would cost one request per receiver per grain.
     */
    scheduleReceiverActive(g:any, delay = 100){
        if(!g || typeof g.path !== "string") return;
        let receiverId = g.path;
        let post = (g.hasOwnProperty("post") && typeof g.post == "object") ? g.post : null;
        if(!post || !receiverActiveRead(post)){
            this.mxlRepatched.delete(receiverId);
            this.mxlRetry.delete(receiverId);
            if(this.nmosState.receiverActiveData[receiverId]){
                delete this.nmosState.receiverActiveData[receiverId];
                this.updateCrosspoint();
            }
            return;
        }
        // Another controller can re-point such a receiver without IS-04
        // changing at all, so these few are re-read now and then as well.
        if(!this.receiverActiveRefresh){
            this.receiverActiveRefresh = setInterval(()=>{
                // Spread over 10 s rather than sent in one burst.
                let due = Object.entries(this.nmosState.receivers).filter(([rid, r]:any)=>receiverActiveRead(r));
                due.forEach(([rid, r]:any, i)=>{
                    this.scheduleReceiverActive({path:rid, post:r}, Math.floor(i * 10000 / due.length));
                });
            }, 30000);
        }
        let existing = this.receiverActiveTimers.get(receiverId);
        if(existing){ clearTimeout(existing); }
        this.receiverActiveTimers.set(receiverId, setTimeout(()=>{
            this.receiverActiveTimers.delete(receiverId);
            this.getReceiverActive(receiverId);
        }, delay));
    }

    async getReceiverActive(receiverId:string){
        let seq = (this.receiverActiveSeq.get(receiverId) || 0) + 1;
        this.receiverActiveSeq.set(receiverId, seq);
        let hrefs:string[] = [];
        let deviceId = "";
        try{
            let receiver:any = this.nmosState.receivers[receiverId];
            deviceId = receiver.device_id;
            hrefs = this.is05Hrefs(this.nmosState.devices[deviceId]);
        }catch(e){}
        if(hrefs.length == 0){ return; }
        let read = false;
        try{
            let response:any = await this.viaDevice("IS-05", deviceId, hrefs,
                (href)=>axios.get(joinHref(href, "single/receivers/" + receiverId + "/active"), deviceRequest(10000)));
            read = true;
            {
                if(this.receiverActiveSeq.get(receiverId) !== seq){ return; }
                // Gone or connected by name in the meantime: drop, do not keep.
                let changed = receiverActiveChanged(this.nmosState.receiverActiveData[receiverId], response.data);
                if(!receiverActiveRead(this.nmosState.receivers[receiverId])){
                    changed = !!this.nmosState.receiverActiveData[receiverId];
                    delete this.nmosState.receiverActiveData[receiverId];
                }else{
                    this.nmosState.receiverActiveData[receiverId] = response.data;
                    // An MXL receiver taking a sender by name is kept on the
                    // flow that sender writes, see repointMxlReceivers. Also
                    // on an unchanged read: a claim released after a failed
                    // attempt is tried again here.
                    let rx:any = this.nmosState.receivers[receiverId];
                    let named = mxlNamedSender(rx?.subscription, response.data);
                    if(named && transportFamily(rx?.transport) === "mxl"){
                        this.repointMxlReceivers(named);
                    }
                    // Naming none, it may still be due to follow a sender off
                    // a flow it left.
                    if(!named){
                        for(const [senderId, from] of Array.from(this.mxlPendingFrom)){
                            if(mxlReceiverReads(response.data, from)){ this.followPendingMxl(senderId); }
                        }
                    }
                }
                // The periodic reads mostly find nothing new; a rebuild each
                // would cost a full crosspoint update per receiver.
                if(changed){ this.updateCrosspoint(); }
                return;
            }
        }catch(e:any){
            // A device unreachable on every href stays quiet here, as before:
            // the periodic reads would repeat it. An error answer is logged.
            if(read || !allUnreachable(e)){
                SyncLog.log("warn", "NMOS", "Can not get active configuration of receiver: " + receiverId, {error: e?.message, hrefs: e?.tried || hrefs});
            }
        }
        // Nothing read: what was read before no longer counts.
        if(this.receiverActiveSeq.get(receiverId) === seq && this.nmosState.receiverActiveData[receiverId]){
            delete this.nmosState.receiverActiveData[receiverId];
            this.updateCrosspoint();
        }
    }

    updateSyncConnectionState() {
        // Every registry connect / disconnect passes here: peer-to-peer
        // decides whether it runs. (It calls back here when it changes.)
        if(!this.p2pEvaluating){
            this.p2pEvaluating = true;
            try{ this.p2p?.evaluate(); }catch(e){}
            finally{ this.p2pEvaluating = false; }
        }
        let list = [];
        this.nmosRegistryList.forEach((registry) => {
            let entry:any = structuredClone(registry);
            //let entry = JSON.parse(JSON.stringify(registry));
            entry.connected = [];
            try {
                const url = "http://" + registry.ip + ":" + registry.port + "";
                let endpoints = ["nodes", "devices", "sources", "senders", "receivers", "flows"];
                endpoints.forEach((e) => {
                    Object.keys(this.connections).forEach((c)=>{
                        if(c.startsWith(url + "_/" + e )){
                            if (this.connections[c].ws.readyState == WebSocket.OPEN) {
                                entry.connected.push({endpoint:e, version:this.connections[c].version, downgrade:this.connections[c].downgrade || "", connected:true});
                            }else{
                                entry.connected.push({endpoint:e, version:this.connections[c].version, downgrade:this.connections[c].downgrade || "", connected:false});
                            }
                        }
                    })
                });
            } catch (e) {}
            list.push(entry);
        });
        let dnssdEnabled = true;
        let dnssdOverride = "";
        try{
            dnssdEnabled = this.settings?.registryDiscovery?.unicastDnssd !== false;
            dnssdOverride = "" + (this.settings?.registryDiscovery?.domain || "");
        }catch(e){}
        const next = {
            registries: list,
            dnssd: { enabled: dnssdEnabled, override: dnssdOverride, domains: this.lastDnssdDomains },
            peerToPeer: this.p2p ? this.p2p.status() : { enabled: false, active: false, nodes: [] }
        };

        // Publish only on an actual change. This used to re-arm itself every
        // 2 s forever — recomputing and re-publishing identical data (with a
        // structuredClone per registry) even with zero clients connected.
        // Everything that can change it already calls this method directly:
        // ws open/close, registry switch, discovery results.
        let serialized = "";
        try{ serialized = JSON.stringify(next); }catch(e){ serialized = ""; }
        if(serialized && serialized === this.lastConnectionStateJson){
            return;
        }
        this.lastConnectionStateJson = serialized;
        this.syncConnectionState.setState(next);
    }
    private lastConnectionStateJson = "";


    reconnectOnChanges(senderId:string){
        CrosspointAbstraction.instance.reconnectOnChangesFromNmos(senderId);
    }


    /**
     * "Renew from Pool" — force every active sender onto a fresh address.
     *
     * The naive version (just calling reconcileSenderWithLease for every id)
     * was buggy: senders that already had a lease never got re-allocated,
     * since ensureLease() returns the existing lease when one is present.
     * The fix is to RELEASE every active sender's lease first so the
     * allocator pool is full again, then reconcile each one — that path
     * allocates fresh and PATCHes the device.
     *
     * To avoid hammering devices with simultaneous IS-05 PATCHes when there
     * are many senders, the reconciles are spaced ~30ms apart.
     */
    public sweepAllSenders(){
        try{
            let manager = MulticastLeaseManager.instance;
            if(!manager) return;

            // Collect ids in two buckets — active senders get a re-allocation,
            // inactive ones keep waiting (they'll be reconciled the moment
            // their subscription.active flips true via the IS-04 WS event).
            let activeIds: string[] = [];
            for(let senderId in this.nmosState.senders){
                let sender = this.nmosState.senders[senderId];
                if(!sender) continue;
                if(!usesMulticastLease(sender)){
                    // A lease taken before non-RTP senders were passed over
                    // blocks its pair for good; return it.
                    if(manager.getLease(senderId)){ manager.releaseLeases([senderId]); }
                    continue;
                }
                if(sender.subscription && sender.subscription.active){
                    activeIds.push(senderId);
                }
            }

            // Step 1 — return every active sender's pair to the pool.
            if(activeIds.length > 0){
                manager.releaseLeases(activeIds);
                SyncLog.log("info", "Multicast Lease", "Renew from Pool: released " + activeIds.length + " active sender lease(s).");
            }

            // Step 2 — reconcile each one with a small delay between PATCHes.
            // 30ms × N still gives sub-second total for typical (≤30 senders)
            // deployments while preventing simultaneous-PATCH timeouts on
            // devices that throttle their IS-05 endpoint.
            const DELAY_MS = 30;
            activeIds.forEach((senderId, idx) => {
                setTimeout(()=>{
                    try{
                        this.reconcileSenderWithLease(senderId, true);
                    }catch(e:any){
                        SyncLog.log("warn", "Multicast Lease", "Renew failed for " + senderId + ": " + e.message);
                    }
                }, idx * DELAY_MS);
            });
        }catch(e){}
    }

    /**
     * Walk every active sender and adopt its *current* IS-05 destination IPs
     * as the lease, instead of allocating new ones from the pool. Used when
     * the user enables Auto-Allocation and wants to keep existing streams
     * untouched. Falls back to a fresh allocation per-sender if adoption is
     * not possible (no IP set yet, collision with another lease, etc.).
     */
    public adoptCurrentSenderIPs(){
        let manager = MulticastLeaseManager.instance;
        if(!manager) return;
        try{
            for(let senderId in this.nmosState.senders){
                try{
                    let sender = this.nmosState.senders[senderId];
                    if(!sender) continue;
                    if(!usesMulticastLease(sender)){
                        if(manager.getLease(senderId)){ manager.releaseLeases([senderId]); }
                        continue;
                    }
                    let isActive = !!(sender.subscription && sender.subscription.active);
                    if(!isActive) continue;
                    if(manager.getLease(senderId)) continue;  // already has a lease

                    let flow:any = this.nmosState.flows[sender.flow_id];
                    if(!flow) continue;
                    let source:any = this.nmosState.sources[flow.source_id];
                    let mediaType:string = flow.media_type || "";
                    let channels:number = 0;
                    try{
                        if(source && Array.isArray(source.channels)){
                            channels = source.channels.length;
                        }
                    }catch(e){}

                    let deviceLabel = "";
                    let nodeId = "";
                    try{
                        let dev = this.nmosState.devices[sender.device_id];
                        if(dev){ deviceLabel = dev.label || ""; nodeId = dev.node_id || ""; }
                    }catch(e){}

                    let activeData:any = (this.nmosState as any).senderActiveData?.[senderId];
                    let primaryIp = "";
                    let secondaryIp = "";
                    let port = 5004;
                    if(activeData && Array.isArray(activeData.transport_params)){
                        let tp0 = activeData.transport_params[0];
                        let tp1 = activeData.transport_params[1];
                        if(tp0 && typeof tp0.destination_ip === "string"){ primaryIp = tp0.destination_ip; }
                        if(tp1 && typeof tp1.destination_ip === "string"){ secondaryIp = tp1.destination_ip; }
                        if(tp0 && typeof tp0.destination_port === "number" && tp0.destination_port > 0){
                            port = tp0.destination_port;
                        }
                    }

                    let lease:any = null;
                    if(primaryIp){
                        lease = manager.adoptLease({
                            senderId, mediaType, channels, deviceLabel, nodeId, port,
                            primaryIp, secondaryIp
                        });
                    }
                    if(!lease){
                        // Adoption failed (no current IP / collision) → fall
                        // back to a fresh pool allocation for this one.
                        manager.ensureLease({ senderId, mediaType, channels, deviceLabel, nodeId, port, isActive: true });
                        // And reconcile so the device actually gets the new IP.
                        this.reconcileSenderWithLease(senderId);
                    }
                    // Adopted leases match the device's current IPs, so no
                    // PATCH is needed — reconcile would be a no-op.
                }catch(e){}
            }
        }catch(e){}
    }

    /**
     * Return a set of all destination IPs that NMOS-known senders currently
     * advertise in their IS-05 active transport_params. Used by the Multicast
     * Lease Manager to avoid handing out an address that's already in use on
     * the wire, even by senders that don't yet have a managed lease.
     *
     * The `excludeSenderId` is excluded from the scan (so a sender being
     * allocated doesn't conflict with its own previous addresses).
     */
    public getActiveSenderIps(excludeSenderId?: string): Set<string> {
        const ips: Set<string> = new Set<string>();
        try{
            const data:any = (this.nmosState as any).senderActiveData;
            if(!data) return ips;
            for(const id in data){
                if(excludeSenderId && id === excludeSenderId) continue;
                const active = data[id];
                if(!active || !Array.isArray(active.transport_params)) continue;
                active.transport_params.forEach((tp:any) => {
                    if(tp && typeof tp.destination_ip === "string" && tp.destination_ip){
                        ips.add(tp.destination_ip);
                    }
                });
            }
        }catch(e){}
        return ips;
    }

    /**
     * Find whether the given sender's multicast IPs collide with any *other*
     * currently active sender on the same leg index. Returns null if there's
     * no conflict, otherwise returns the offending sender's label, id, the
     * conflicting leg index and the multicast IP.
     *
     * Same-sender legs do NOT conflict with each other (primary/secondary
     * failover is allowed to use the same multicast). Cross-leg comparison
     * is also allowed — only leg 0 of one sender vs leg 0 of another etc.
     */
    /**
     * Whether two senders (NMOS ids) are the same stream passed through a gateway —
     * an NMOS Federation copy without NAT and its original (senderAlias.ts). Such a
     * pair shares a multicast by design and is no conflict.
     */
    sameStreamSenders(aId:string, bId:string): boolean {
        return sameStream(this.nmosState.senders[aId], this.nmosState.senders[bId]);
    }

    findMulticastConflict(senderId:string, legs?:number[]): { id:string, label:string, leg:number, multicast:string } | null {
        try{
            let activeData:any = (this.nmosState as any).senderActiveData?.[senderId];
            if(!activeData || !Array.isArray(activeData.transport_params)){
                return null;
            }
            // Build the list of multicasts we want to claim, per leg index
            // (only those in `legs` when given).
            let ourLegs: Array<{ index:number, ip:string }> = [];
            activeData.transport_params.forEach((tp:any, index:number)=>{
                if(legs && !legs.includes(index)){ return; }
                if(tp && typeof tp.destination_ip === "string" && tp.destination_ip){
                    ourLegs.push({ index, ip: tp.destination_ip });
                }
            });
            if(ourLegs.length === 0){
                return null;
            }
            // Iterate every OTHER sender that is currently active.
            const self = this.nmosState.senders[senderId];
            for(let otherId in this.nmosState.senders){
                if(otherId === senderId){ continue; }
                let other = this.nmosState.senders[otherId];
                if(!other || !other.subscription || !other.subscription.active){
                    continue;
                }
                // The same stream passed through a gateway is not a conflict (senderAlias.ts).
                if(sameStream(self, other)){ continue; }
                let otherActive:any = (this.nmosState as any).senderActiveData?.[otherId];
                if(!otherActive || !Array.isArray(otherActive.transport_params)){
                    continue;
                }
                for(let leg of ourLegs){
                    let tp = otherActive.transport_params[leg.index];
                    if(tp && typeof tp.destination_ip === "string" && tp.destination_ip === leg.ip){
                        let label = other.label || otherId;
                        // Add device label as prefix for context
                        try{
                            let dev = this.nmosState.devices[other.device_id];
                            if(dev && dev.label){
                                label = dev.label + " / " + label;
                            }
                        }catch(e){}
                        return { id: otherId, label, leg: leg.index, multicast: leg.ip };
                    }
                }
            }
        }catch(e){}
        return null;
    }


    async connectionGetSenderInfo(senderId:string){
        let info:CrosspointConnectionSenderInfo = {
            senderId: senderId,
            interfaces:[],
            manifestFile:"",
            active:false,
            error:"",
            transport:""
        }
        let deviceId
        let device 
        let nodeId 
        let node 
        let flowId
        let sender
        let flow 
        let manifest
        try{
            sender = this.nmosState.senders[senderId]
            flowId = sender.flow_id
            deviceId = sender.device_id;
            device = this.nmosState.devices[deviceId];
            nodeId = device.node_id;
            node = this.nmosState.nodes[nodeId];
        }catch(e){
            info.error = "Sender not available in NMOS";
            return info;
        }

        // TODO: need to load manifest always
        // Now: Always load manifest
        //if(this.nmosState.sendersManifestDetail.hasOwnProperty(senderId)){
        //    manifest = this.nmosState.sendersManifestDetail[senderId]
        //    info.manifestFile = manifest._RAWSDP;
        //}else{
            // Load manifest
            // An MXL sender has no transport file (BCP-007-03: manifest_href
            // is null). What a receiver needs is the flow and domain the
            // sender resolved, which its IS-05 /active carries.
            if(sender.transport == TRANSPORT_MXL){
                try{
                    let hrefs = this.is05Hrefs(device);
                    if(hrefs.length == 0){
                        info.error = "MXL sender advertises no IS-05 control";
                        return info;
                    }
                    let active:any = await this.viaDevice("IS-05", sender.device_id, hrefs,
                        (href)=>axios.get(joinHref(href, "single/senders/" + senderId + "/active"), deviceRequest(10000)));
                    info.mxl = mxlEndpointFromActive(active.data);
                    info.mxlEnabled = active.data?.master_enable !== false;
                }catch(e:any){
                    info.error = "Can not read MXL flow from sender: " + (e?.message || e?.code);
                    return info;
                }
            }else if(isIs07Kind(transportKind(sender.transport))){
                // IS-07 has no transport file either: where the events are
                // (a WebSocket server, or a broker and topic) is in /active.
                try{
                    let hrefs = this.is05Hrefs(device);
                    if(hrefs.length == 0){
                        info.error = "Event sender advertises no IS-05 control";
                        return info;
                    }
                    let active:any = await this.viaDevice("IS-05", sender.device_id, hrefs,
                        (href)=>axios.get(joinHref(href, "single/senders/" + senderId + "/active"), deviceRequest(10000)));
                    info.is07 = is07EndpointFromActive(transportKind(sender.transport), active.data, this.is07Fallback(senderId));
                }catch(e:any){
                    info.error = "Can not read the event endpoint from sender: " + (e?.message || e?.code);
                    return info;
                }
            }else{
            try{
                let sdp = await axios.get(sender.manifest_href)
                info.manifestFile = sdp.data;
            }catch(e){
                info.error = "Can not load Manifest from sender: " + e.code;
                return info;
            }
            }
        //}

        sender.interface_bindings.forEach((name:any)=>{
            node.interfaces.forEach((inter:any)=>{
                if(inter.name == name){
                    info.interfaces.push({name:name,mac:inter.port_id});
                }
            })
        });

        info.transport = transportKind(sender.transport);

        info.active = sender.subscription.active;

        return info
    }

    /** A receiver's IS-05 /constraints, null when it cannot be read. */
    private async readReceiverConstraints(device:any, receiver:any, receiverId:string):Promise<any>{
        try{
            let hrefs = this.is05Hrefs(device);
            if(hrefs.length > 0){
                return (await this.viaDevice("IS-05", receiver.device_id, hrefs,
                    (href)=>axios.get(joinHref(href, "single/receivers/" + receiverId + "/constraints"), deviceRequest(10000)))).data;
            }
        }catch(e){}
        return null;
    }

    // Legs of an RTP receiver, from its /constraints: read once, until its
    // device changes in the registry. The promise is what is kept, so two
    // switches in a row wait for the same answer and stay in order.
    private receiverLegs: Map<string, { version:string, count:Promise<number> }> = new Map();
    private async receiverLegCount(device:any, receiver:any, receiverId:string):Promise<number>{
        const version = "" + device?.version;
        let known = this.receiverLegs.get(receiverId);
        if(!known || known.version !== version){
            known = { version, count: this.readReceiverConstraints(device, receiver, receiverId).then((c)=>{
                const n = legCountOf(c, null), bindings = (receiver.interface_bindings || []).length;
                if(n > 0 && n !== bindings){
                    SyncLog.log("verbose", "NMOS Connect", "Receiver " + receiverId + " has " + n + " leg(s) in IS-05, but IS-04 interface_bindings lists " + bindings + " interface(s).");
                }
                return n;
            }) };
            this.receiverLegs.set(receiverId, known);
        }
        const count = await known.count;
        if(count === 0){
            // Not readable: what else is known, and ask again next time.
            if(this.receiverLegs.get(receiverId) === known){ this.receiverLegs.delete(receiverId); }
            return legCountOf(this.nmosState.receiverActiveData?.[receiverId], receiver.interface_bindings);
        }
        return count;
    }

    /** What IS-04 says about an event sender: the source of its flow and
     *  its device's Events API (urn:x-nmos:control:events). */
    is07Fallback(senderId:string):{ sourceId?:string, eventsHref?:string }{
        let out:{ sourceId?:string, eventsHref?:string } = {};
        try{
            let sender = this.nmosState.senders[senderId];
            let flow = this.nmosState.flows[sender.flow_id];
            if(flow && flow.source_id){ out.sourceId = "" + flow.source_id; }
            let device = this.nmosState.devices[sender.device_id];
            let ctl = (device?.controls || []).find((c:any) => typeof c?.type === "string" && c.type.startsWith("urn:x-nmos:control:events") && typeof c.href === "string");
            if(ctl){ out.eventsHref = ctl.href; }
        }catch(e){}
        return out;
    }

    async makeConnection(receiverId:string, senderInfo: CrosspointConnectionSenderInfo){

        if(senderInfo.error != ""){
            SyncLog.log("warning", "NMOS Connect", "No valid sender Info: " + senderInfo.error);
            throw new Error(senderInfo.error);
        }

        // IS-05 v1.x: `requested_time` MUST NOT be supplied for
        // `activate_immediate` activations. Sending `null` works on most
        // devices but strict implementations (Merging Anubis) reject the
        // whole PATCH with HTTP 500. So we leave it absent.
        let patch: any = {
            activation: {
                mode: "activate_immediate",
             },
            transport_params: [],
        };



        if(senderInfo.senderId){
            patch.sender_id = senderInfo.senderId;
        }else{
            // Virtual sender — no NMOS sender to bind to. Send null
            // explicitly so strict IS-05 implementations accept the
            // PATCH (empty string is not a valid sender_id).
            patch.sender_id = null;
        }

        let deviceId
        let device
        let nodeId
        let node
        let receiver
        try{
            receiver = this.nmosState.receivers[receiverId]
            deviceId = receiver.device_id;
            device = this.nmosState.devices[deviceId];
            nodeId = device.node_id;
            node = this.nmosState.nodes[nodeId];
        }catch(e){
            SyncLog.log("warning", "NMOS Connect", "Receiver with ID: "+receiverId+" is not available in NMOS");
            throw new Error("NMOS: Receiver not available. (Offline?)");
        }

        let interfaces = [];
        receiver.interface_bindings.forEach((name:any)=>{
            node.interfaces.forEach((inter:any)=>{
                if(inter.name == name){
                    interfaces.push({name:name,mac:inter.port_id});
                }
            })
        });

        // Parse the SDP so we can build EXPLICIT transport_params per leg
        // (multicast_ip / destination_port / source_ip). Some receivers
        // (Anubis among them) reject `{interface_ip:"auto"}` when the SDP
        // has fewer media blocks than the receiver has interface_bindings,
        // so we MUST also disable the surplus legs with rtp_enabled:false.
        let sdpLegs: Array<{ multicast_ip:string, destination_port:number, source_ip:string }> = [];
        if(senderInfo.transport == "rtp.mcast" || senderInfo.transport == "rtp"){
            try{
                let parsedSdp:any = sdpTransform.parse(senderInfo.manifestFile || "");
                if(parsedSdp && Array.isArray(parsedSdp.media)){
                    sdpLegs = parsedSdp.media.map((m:any) => {
                        let destIp = "";
                        let srcIp  = "";
                        try{
                            if(m.sourceFilter && m.sourceFilter.destAddress){
                                destIp = "" + m.sourceFilter.destAddress;
                                srcIp  = "" + (m.sourceFilter.srcList || "");
                            }else if(m.connection && m.connection.ip){
                                destIp = ("" + m.connection.ip).split("/")[0];
                            }else if(parsedSdp.connection && parsedSdp.connection.ip){
                                destIp = ("" + parsedSdp.connection.ip).split("/")[0];
                            }
                        }catch(e){}
                        let port = (typeof m.port === "number" && m.port > 0) ? m.port : 5004;
                        return { multicast_ip: destIp, destination_port: port, source_ip: srcIp };
                    });
                }
            }catch(e){
                SyncLog.log("warning", "NMOS Connect", "Could not parse SDP for transport_params: " + (e?.message || e));
            }
        }

        if(senderInfo.senderId == "disconnect"){
            patch = buildDisconnectPatch();
            // A connect sent just before may still be reading this receiver's
            // legs: wait for the same answer, so the disconnect stays last.
            if(this.receiverLegs.has(receiverId)){ await this.receiverLegCount(device, receiver, receiverId); }
        }else if(receiver.transport == TRANSPORT_MXL){
            // BCP-007-03: an MXL receiver is pointed at a flow in a domain,
            // with no transport file and exactly one set of parameters.
            if(senderInfo.transport != "mxl" || !senderInfo.mxl){
                SyncLog.log("warning", "NMOS Connect", "An MXL receiver can only take an MXL sender, got transport: " + (senderInfo.transport || "unknown"));
                throw new Error("An MXL receiver can only take an MXL sender.");
            }
            // No constraints to read: the device answers for the domain itself.
            let constraints = await this.readReceiverConstraints(device, receiver, receiverId);
            try{
                patch = buildMxlReceiverPatch(patch.sender_id ?? null, senderInfo.mxl, constraints);
            }catch(e:any){
                let id = SyncLog.log("warning", "NMOS Connect", e.message, {receiverId, sender:senderInfo.senderId});
                // The receiver's constraints exclude the flow: a refusal,
                // see mxlFollow.mxlRefused.
                throw Object.assign(new LoggedError(e.message, id), {refused:true});
            }
        }else if(isIs07Kind(transportKind(receiver.transport))){
            // IS-07: the receiver is pointed at the sender's WebSocket server
            // or broker and topic, with no transport file.
            let rxKind = transportKind(receiver.transport);
            if(senderInfo.transport != rxKind || !senderInfo.is07){
                let msg = "A " + rxKind + " event receiver can only take a " + rxKind + " event sender, got transport: " + (senderInfo.transport || "unknown");
                let id = SyncLog.log("warning", "NMOS Connect", msg, {receiverId, sender:senderInfo.senderId});
                throw Object.assign(new LoggedError(msg, id), {refused:true});
            }
            let constraints = await this.readReceiverConstraints(device, receiver, receiverId);
            patch = buildIs07ReceiverPatch(patch.sender_id ?? null, senderInfo.is07, constraints, (receiver.interface_bindings || []).length);
        }else{
        let receiverLegCount = await this.receiverLegCount(device, receiver, receiverId);
        if(senderInfo.transport == "rtp.mcast" || senderInfo.transport == "rtp"){
            patch.transport_params = buildRtpTransportParams(receiverLegCount, sdpLegs);
        }else if(isIs07Kind(senderInfo.transport)){
            // An event sender has nothing an RTP receiver could join.
            SyncLog.log("warning", "NMOS Connect", "A " + senderInfo.transport + " event sender cannot feed a " + (transportKind(receiver.transport) || "non-IS-07") + " receiver.");
            throw new Error("An event sender can only feed an event receiver of the same transport.");
        }else if(senderInfo.transport == "mxl"){
            // An MXL flow lives in shared memory on a host; a network
            // receiver has nothing to join.
            SyncLog.log("warning", "NMOS Connect", "An MXL sender cannot feed a " + transportKind(receiver.transport) + " receiver.");
            throw new Error("An MXL sender can only feed an MXL receiver.");
        }else{
            SyncLog.log("warning", "NMOS Connect", "Sender has no transport Information.");
            throw new Error("Transport Type missing.");
        }

        if(senderInfo.transport == "rtp.mcast" || senderInfo.transport == "rtp"){
            let manifest = senderInfo.manifestFile;

            if(this.settings.fixSdpBugs){
                manifest = manifest.replace("colorimetry=UNSPECIFIED;", "colorimetry=BT709;");
                manifest = manifest.replace("TCS=UNSPECIFIED;", "TCS=SDR;");
            }

            patch.transport_file = {
                type: "application/sdp",
                data: manifest,
            };
        }

        patch.master_enable = true;
        }

        let controlHrefs = this.is05Hrefs(device);
        let patchHref = "";
        try{
            let result:any = await this.viaDevice("IS-05", receiver.device_id, controlHrefs, (href)=>{
                patchHref = joinHref(href, "single/receivers/" + receiverId + "/staged");
                return axios.patch(patchHref, patch, deviceRequest(30000));
            });
            // The device's own answer goes into the log line: what it
            // staged is the only way to see which of our parameters it
            // took, silently changed or ignored.
            return SyncLog.log("success", "nmos_connect", "Successfully patched: "+receiverId, {href:patchHref, data:patch, status:result?.status, response:result?.data})
        }catch(e:any){
            if(allUnreachable(e)){
                let id = SyncLog.log("error", "nmos_connect", "Receiver Control unreachable.",{controlHrefs, tried:e.tried, patch});
                throw new LoggedError("Receiver Control unreachable.", id);
            }
            if(axios.isAxiosError(e)){
                // The device's own text, for a 500 as much as for a 400.
                const why = failedBecause(e.response?.status, e.response?.data, e.code);
                let id = SyncLog.log("error", "nmos_connect", "Receiver "+receiverId+" "+why,{controlHrefs,failedControl:patchHref,patch, status:e.response?.status, error:e.response?.data, message:e.message});
                throw Object.assign(new LoggedError("Receiver "+why, id), {status:e.response?.status});
            }
            throw new LoggedError("Patch Failed: "+e.message);
        }
    }



    async enableFlow(senderId:string, disable=false):Promise<ActivationResult>{

        try{
            let sender = this.nmosState.senders[senderId];
            let device = this.nmosState.devices[sender.device_id];
            let controlHrefs = this.is05Hrefs(device);

            // Only the sender's own IS-05 knows its legs here, see legCountOf.
            let legCount = legCountOf((this.nmosState as any).senderActiveData?.[senderId], null);
            let patch:any = buildSenderEnablePatch(sender.transport, legCount, disable);


            let patchHref = "";
            try{
                let result:any = await this.viaDevice("IS-05", sender.device_id, controlHrefs, (href)=>{
                    patchHref = joinHref(href, "single/senders/" + senderId + "/staged");
                    return axios.patch(patchHref, patch, deviceRequest(30000));
                });
                const not = masterEnableRefused(!disable, result?.data);
                if(not){
                    return { ok:false, message:"Device " + not, log:SyncLog.log("error", "nmos", "Sender "+senderId+" "+not, {href:patchHref, data:patch, status:result?.status, response:result?.data}) };
                }
                return { ok:true, message:"", log:SyncLog.log("success", "nmos", "Successfully " + (disable ? "disabled" : "enabled") + ": "+senderId, {href:patchHref, data:patch, status:result?.status, response:result?.data}) };
            }catch(e:any){
                if(allUnreachable(e)){
                    return { ok:false, message:"Connection API unreachable.", log:SyncLog.log("error", "nmos", "Sender "+senderId+": Connection API unreachable.", {controlHrefs, tried:e.tried, patch}) };
                }else if(axios.isAxiosError(e)){
                    const why = failedBecause(e.response?.status, e.response?.data, e.code);
                    return { ok:false, message:"Device " + why, log:SyncLog.log("error", "nmos", "Sender "+senderId+" "+why,{controlHrefs,failedControl:patchHref,patch, status:e.response?.status, error:e.response?.data, message:e.message}) };
                }
                return { ok:false, message:e?.message || "Request failed.", log:"" };
            }
        }catch(e:any){
            return { ok:false, message:"Sender not available in NMOS.", log:"" };
        }

    }


    /**
     * Auto-Activate Sender for a sender that is on already: master_enable
     * true, but a leg with rtp_enabled false sends nothing. Its /active is read
     * fresh -- a leg switched off does not change the sender in IS-04, so the
     * copy kept here may be old -- and when a leg is off, the sender gets the
     * on switch's PATCH (master_enable true, rtp_enabled true on every leg).
     * Connects to one sender at the same time share the read and the PATCH.
     * `legs` = the legs that were off ([] = nothing to do), `total` = how many
     * it has, `result` = how the PATCH went (null = none sent), `conflict` =
     * why not sent.
     */
    switchLegsOn(senderId:string): Promise<LegsOn> {
        const running = this.legsOn.get(senderId);
        if(running){ return running; }
        const run = (async () => {
            const none: LegsOn = { legs: [], total: 0, result: null, conflict: "" };
            const sender = this.nmosState.senders[senderId];
            if(!sender || !transportKind(sender.transport).startsWith("rtp")){ return none; }
            if(!(await this.refreshSenderActive(senderId, "connect_crosspoint"))){ return none; }
            const active = (this.nmosState as any).senderActiveData?.[senderId];
            const legs = legsSwitchedOff(sender.transport, active);
            if(legs.length === 0){ return none; }
            const total = active.transport_params.length;
            // A leg switched on must not send to a group another active
            // sender uses on that leg, as for an inactive sender.
            const clash = this.findMulticastConflict(senderId, legs);
            if(clash){
                return { legs, total, result: null, conflict: "Multicast " + clash.multicast + " (Leg " + (clash.leg + 1) + ") is already in use by sender: " + clash.label };
            }
            const result = await this.enableFlow(senderId, false);
            if(result.ok){
                // The device may not report a leg switched on in IS-04; read
                // /active again, so the pages show the legs as they are now.
                if(await this.refreshSenderActive(senderId, "connect_crosspoint")){
                    this.scheduleSyncNmos();
                    this.updateCrosspoint();
                }
            }
            return { legs, total, result, conflict: "" };
        })().finally(() => { this.legsOn.delete(senderId); });
        this.legsOn.set(senderId, run);
        return run;
    }
    private legsOn: Map<string, Promise<LegsOn>> = new Map();


    /**
     * Toggle a receiver's master_enable flag. Used by the Details page
     * to activate / deactivate a receiver without changing its current
     * sender subscription (sender_id and transport_file stay in place).
     */
    async enableReceiver(receiverId:string, disable=false):Promise<ActivationResult>{
        try{
            let receiver = this.nmosState.receivers[receiverId];
            if(!receiver){
                return { ok:false, message:"Receiver not available in NMOS.", log:SyncLog.log("warning", "NMOS", "Cannot toggle receiver, unknown id: " + receiverId) };
            }
            let device = this.nmosState.devices[receiver.device_id];
            let controlHrefs = this.is05Hrefs(device);

            let patch:any = {
                master_enable: !disable,
                activation: {
                    mode: "activate_immediate",
                    requested_time: null
                }
            };

            let patchHref = "";
            try{
                let result:any = await this.viaDevice("IS-05", receiver.device_id, controlHrefs, (href)=>{
                    patchHref = joinHref(href, "single/receivers/" + receiverId + "/staged");
                    return axios.patch(patchHref, patch, deviceRequest(30000));
                });
                const not = masterEnableRefused(!disable, result?.data);
                if(not){
                    return { ok:false, message:"Device " + not, log:SyncLog.log("error", "nmos", "Receiver " + receiverId + " " + not, {href:patchHref, data:patch, status:result?.status, response:result?.data}) };
                }
                return { ok:true, message:"", log:SyncLog.log("success", "nmos", "Successfully " + (disable?"disabled":"enabled") + " receiver: " + receiverId, {href:patchHref, data:patch, status:result?.status, response:result?.data}) };
            }catch(e:any){
                if(allUnreachable(e)){
                    return { ok:false, message:"Connection API unreachable.", log:SyncLog.log("error", "nmos", "Receiver " + receiverId + ": Connection API unreachable.", {controlHrefs, tried:e.tried, patch}) };
                }else if(axios.isAxiosError(e)){
                    let logBody:any = {controlHrefs, failedControl:patchHref, patch, status:e.response?.status};
                    if(e.response){
                        logBody.error = e.response.data;
                    }
                    if(e.code != "ERR_BAD_REQUEST"){
                        logBody.message = e.message;
                    }
                    const why = failedBecause(e.response?.status, e.response?.data, e.code);
                    return { ok:false, message:"Device " + why, log:SyncLog.log("error", "nmos", "Receiver " + receiverId + " " + why, logBody) };
                }
                return { ok:false, message:e?.message || "Request failed.", log:"" };
            }
        }catch(e:any){
            return { ok:false, message:"Receiver not available in NMOS.", log:"" };
        }
    }


    /**
     * The link offset of a receiver (linkOffset.ts), read from the device when
     * its window is open. /constraints first: most receivers do not have it
     * and are asked nothing else.
     */
    async getLinkOffset(receiverId:string):Promise<LinkOffsetInfo>{
        return (await this.readLinkOffset(receiverId)).info;
    }
    private async readLinkOffset(receiverId:string):Promise<{ info:LinkOffsetInfo, legs:boolean[] }>{
        const receiver = this.nmosState.receivers[receiverId];
        const device = receiver ? this.nmosState.devices[receiver.device_id] : null;
        if(!device || transportFamily(receiver.transport) !== "rtp"){ return { info: { ...NO_LINK_OFFSET }, legs: [] }; }
        const constraints = await this.readReceiverConstraints(device, receiver, receiverId);
        const legs = linkOffsetLegs(constraints);
        if(!legs.includes(true)){ return { info: { ...NO_LINK_OFFSET }, legs }; }
        const read = async (what:string)=>(await this.viaDevice("IS-05", receiver.device_id, this.is05Hrefs(device),
            (href)=>axios.get(joinHref(href, "single/receivers/" + receiverId + "/" + what), deviceRequest(10000)))).data;
        const [staged, active] = await Promise.all([read("staged"), read("active")]);
        return { info: linkOffsetInfo(constraints, staged, active), legs };
    }

    /** Set it, in µs or "auto". A receiver that is on is activated again. */
    async setLinkOffset(receiverId:string, value:LinkOffsetValue):Promise<{ ok:boolean, message:string, log:number|string, info:LinkOffsetInfo|null }>{
        const receiver = this.nmosState.receivers[receiverId];
        const device = receiver ? this.nmosState.devices[receiver.device_id] : null;
        if(!device){ return { ok:false, message:"Receiver not available in NMOS.", log:"", info:null }; }
        const controlHrefs = this.is05Hrefs(device);
        let patch:any = null, patchHref = "";
        try{
            const { info: before, legs } = await this.readLinkOffset(receiverId);
            const problem = linkOffsetProblem(value, before);
            if(problem){ return { ok:false, message:problem, log:"", info:before }; }
            patch = buildLinkOffsetPatch(value, legs, before.connected);
            const result:any = await this.viaDevice("IS-05", receiver.device_id, controlHrefs, (href)=>{
                patchHref = joinHref(href, "single/receivers/" + receiverId + "/staged");
                return axios.patch(patchHref, patch, deviceRequest(30000));
            });
            const not = linkOffsetRefused(value, result?.data, legs);
            const data = {href:patchHref, data:patch, status:result?.status, response:result?.data};
            const log = not ? SyncLog.log("error", "nmos", "Receiver " + receiverId + " " + not, data)
                            : SyncLog.log("success", "nmos", "Link offset " + offsetText(value) + (before.connected ? " set: " : " staged for the next connection: ") + receiverId, data);
            // What it really runs with now. A device may still be activating
            // when it answers: not the value yet (with "auto", which it turns
            // into one of its own, still the old one), read once more.
            let info = await this.getLinkOffset(receiverId).catch(()=>null);
            const late = (v:LinkOffsetValue|null, i:number)=>value === "auto" ? v !== "auto" && v === before.running[i] : v !== value;
            if(!not && info?.connected && info.running.some(late)){
                await new Promise((res)=>setTimeout(res, 1000));
                info = await this.getLinkOffset(receiverId).catch(()=>info);
            }
            return { ok:!not, message:not ? "Device " + not : "", log, info };
        }catch(e:any){
            if(allUnreachable(e)){
                return { ok:false, message:"Connection API unreachable.", info:null, log:SyncLog.log("error", "nmos", "Receiver " + receiverId + ": Connection API unreachable.", {controlHrefs, tried:e.tried, patch}) };
            }
            if(axios.isAxiosError(e)){
                const why = failedBecause(e.response?.status, e.response?.data, e.code);
                return { ok:false, message:"Device " + why, info:null, log:SyncLog.log("error", "nmos", "Receiver " + receiverId + " link offset: " + why, {controlHrefs, failedControl:patchHref, patch, status:e.response?.status, error:e.response?.data, message:e.message}) };
            }
            return { ok:false, message:e?.message || "Request failed.", log:"", info:null };
        }
    }


    /** "Node - Device - TX Label" for an NMOS uuid, straight from the
     *  registry state — the fallback behind the crosspoint's own map (which
     *  knows the aliases). Covers flows and sources too, and anything that
     *  never made it into the crosspoint. Returns null for unknown ids. */
    public resourceName(id:string): string|null {
        if(!id) return null;
        try{
            let st:any = this.nmosState;
            if(!st) return null;
            let devPath = (deviceId:string):string => {
                let d = st.devices?.[deviceId];
                if(!d) return "";
                let n = st.nodes?.[d.node_id];
                return (n?.label ? n.label + " - " : "") + (d.label || d.id || "");
            };
            if(st.senders?.[id]){
                let x = st.senders[id];
                return (devPath(x.device_id) + " - TX " + (x.label || "")).trim();
            }
            if(st.receivers?.[id]){
                let x = st.receivers[id];
                return (devPath(x.device_id) + " - RX " + (x.label || "")).trim();
            }
            if(st.devices?.[id]){ return devPath(id) || null; }
            if(st.nodes?.[id]){ return st.nodes[id].label || null; }
            if(st.flows?.[id]){ return ("Flow " + (st.flows[id].label || "")).trim(); }
            if(st.sources?.[id]){ return ("Source " + (st.sources[id].label || "")).trim(); }
        }catch(e){}
        return null;
    }

    // ---- IS-13 NMOS Annotation ----------------------------------------
    /** Node ids that list the Annotation API in their IS-04 services. */
    public annotatableNodeIds(): Set<string> {
        const out = new Set<string>();
        try{
            for(const id of Object.keys(this.nmosState.nodes || {})){
                if(annotationHref(this.nmosState.nodes[id])){ out.add(id); }
            }
        }catch(e){}
        return out;
    }

    /** What an NMOS id is, for the Annotation API path. */
    public annotationKindOf(id:string): AnnotationKind | null {
        const st:any = this.nmosState;
        if(st.senders?.[id]) return "sender";
        if(st.receivers?.[id]) return "receiver";
        if(st.devices?.[id]) return "device";
        if(st.nodes?.[id]) return "node";
        return null;
    }

    /**
     * IS-13: set (string) or reset (null) a resource's label ON THE DEVICE.
     * The device then raises the resource's IS-04 version and the registry
     * pushes the new label to every Controller, this one included — the
     * crosspoint does not write the label into its own state.
     */
    public async annotateLabel(kind:AnnotationKind, id:string, label:string|null): Promise<void> {
        await this.annotateResource(kind, id, buildLabelPatch(label), label === null ? "reset the label of " : "set the label of ");
    }

    /** The IS-04 resource behind an annotation kind and id, as the registry has it. */
    public annotationResource(kind:AnnotationKind, id:string): any {
        const st:any = this.nmosState;
        if(kind === "node") return st.nodes?.[id] || null;
        return st[kind + "s"]?.[id] || null;
    }

    /**
     * IS-13: one PATCH to a resource's Annotation API endpoint, the body as
     * built by annotation.ts / annotationNotes.ts. `what` names it in the
     * log ("set the label of "). Rejects with the device's own words.
     */
    public async annotateResource(kind:AnnotationKind, id:string, body:any, what:string): Promise<void> {
        const st:any = this.nmosState;
        let nodeId = "";
        if(kind === "node"){ nodeId = id; }
        else if(kind === "device"){ nodeId = st.devices?.[id]?.node_id || ""; }
        else {
            const r = kind === "sender" ? st.senders?.[id] : st.receivers?.[id];
            nodeId = st.devices?.[r?.device_id]?.node_id || "";
        }
        const bases = annotationHrefs(st.nodes?.[nodeId]);
        if(bases.length == 0){ throw new Error("This device does not offer IS-13 annotation."); }
        let href = "";
        try{
            const r:any = await this.viaDevice("IS-13", nodeId, bases, (base)=>{
                href = base + annotationPath(kind, id);
                return axios.patch(href, body, deviceRequest(10000));
            });
            SyncLog.log("success", "annotation", "IS-13 " + what + kind + " " + id,
                { href, data: body, status: r?.status, response: r?.data });
        }catch(e:any){
            const fallback = allUnreachable(e) ? "IS-13 Annotation API unreachable (" + (e.tried || []).join(", ") + ")"
                : "IS-13 PATCH failed: " + (e?.message || e);
            const msg = annotationErrorText(e?.response?.status, e?.response?.data, fallback);
            SyncLog.log("error", "annotation", msg + " — " + kind + " " + id, { href, data: body, status: e?.response?.status, error: e?.response?.data });
            throw new Error(msg);
        }
    }

    // Resolves true once the device accepted the PATCH, false otherwise —
    // the lease reconcile paces its retries on it.
    async setFlowMulticast(senderId:string, data:any): Promise<boolean>{

        try{
            let sender = this.nmosState.senders[senderId];
            if(!hasRtpDestination(sender)){
                SyncLog.log("warning", "nmos", "Sender "+senderId+" is not an RTP sender; it has no destination to set.");
                return false;
            }
            let device = this.nmosState.devices[sender.device_id];
            let controlHrefs = this.is05Hrefs(device);

            let legCount = legCountOf((this.nmosState as any).senderActiveData?.[senderId], sender.interface_bindings);
            if(legCount < 1){ legCount = 1; }

            // Also stretch the array if the requested index demands it
            if(Array.isArray(data.legs)){
                data.legs.forEach((l:any)=>{
                    if(typeof l.index === "number" && l.index + 1 > legCount){
                        legCount = l.index + 1;
                    }
                });
            }

            // transport_params is positional, so a PATCH that touches leg 0
            // must still carry an entry for leg 1. An empty object is legal
            // IS-05 ("leave this leg as it is"), but several devices choke on
            // it — they either reject the PATCH or wipe the leg. Send the
            // leg's CURRENT active parameters instead: same meaning, spelled
            // out in the device's own vocabulary. Only where no active
            // snapshot exists do we fall back to {}.
            let activeParams:any[] = [];
            try{
                let active:any = (this.nmosState as any).senderActiveData?.[senderId];
                if(active && Array.isArray(active.transport_params)){
                    activeParams = active.transport_params;
                }
            }catch(e){}

            let transportParams:any[] = [];
            let legsWithoutSnapshot = 0;
            for(let i=0;i<legCount;i++){
                let cur = activeParams[i];
                if(cur && typeof cur === "object" && !Array.isArray(cur)){
                    // Drop empty values while copying: an inactive sender can
                    // report destination_ip "" / null, and echoing that back
                    // is exactly the kind of thing a device rejects.
                    // source_ip is dropped as well: which local address a
                    // sender transmits from is the device's business — it maps
                    // each leg to its own interface_binding. We read it (the
                    // details page shows it), we never write it, not even by
                    // echoing the device's own value back at it.
                    let copy:any = {};
                    for(let k of Object.keys(cur)){
                        if(k === "source_ip"){ continue; }
                        let v = (cur as any)[k];
                        if(v === null || v === undefined || v === ""){ continue; }
                        copy[k] = v;
                    }
                    if(Object.keys(copy).length > 0){
                        transportParams.push(copy);
                    }else{
                        transportParams.push({});
                        legsWithoutSnapshot++;
                    }
                }else{
                    transportParams.push({});
                    legsWithoutSnapshot++;
                }
            }
            if(legsWithoutSnapshot > 0){
                SyncLog.log("verbose", "nmos", "setFlowMulticast " + senderId + ": " + legsWithoutSnapshot +
                    " of " + legCount + " leg(s) have no IS-05 active snapshot — sending an empty object for those.");
            }

            // Preserve the sender's current master_enable across the PATCH.
            // Per IS-05 a missing field means "leave unchanged", but some
            // firmwares (notably Merging Anubis) misread the omission and
            // deactivate the sender when only transport_params change. By
            // echoing back whatever subscription.active is right now we
            // make the behaviour deterministic across vendors.
            let currentMasterEnable = false;
            try{
                let s:any = this.nmosState.senders?.[senderId];
                if(s && s.subscription){
                    currentMasterEnable = !!s.subscription.active;
                }
                // Also consult the cached IS-05 active snapshot — its
                // master_enable is authoritative when present.
                let active:any = (this.nmosState as any).senderActiveData?.[senderId];
                if(active && typeof active.master_enable === "boolean"){
                    currentMasterEnable = active.master_enable;
                }
            }catch(e){}

            let patch:any = {
                "receiver_id": null,
                "master_enable": currentMasterEnable,
                "activation": {
                    "mode": "activate_immediate",
                    "requested_time": null,
                },
                "transport_params": transportParams
            };

            // A touched leg always carries the COMPLETE destination pair, even
            // when the caller only changed one half. IS-05 says a missing
            // field means "leave it as it is", but several devices treat a
            // transport_params object as the whole truth and reset the field
            // that is not in it — a new multicast then arrives with the port
            // back at the device default. Whatever the caller does not set is
            // filled from the leg's own IS-05 ACTIVE values, so the PATCH
            // states what the device already has instead of staying silent.
            let meaningfulChange = false;
            let incompleteLegs:number[] = [];
            data.legs.forEach((l)=>{
                if(typeof l.index !== "number" || l.index < 0 || l.index >= legCount){
                    return;
                }
                // The leg's current parameters (copied from the active
                // snapshot above, empty values already dropped).
                let cur:any = transportParams[l.index] || {};
                // No source_ip here either — we used to send "auto", which is
                // still an instruction about the sender's own interface.
                let leg:any = {};
                if(l.multicast !== undefined && l.multicast !== null && l.multicast !== ""){
                    leg.destination_ip = l.multicast;
                    meaningfulChange = true;
                }else if(typeof cur.destination_ip === "string" && cur.destination_ip !== ""){
                    leg.destination_ip = cur.destination_ip;
                }
                if(l.port !== undefined && l.port !== null && l.port !== ""){
                    let p = parseInt(""+l.port);
                    if(!isNaN(p) && p > 0 && p < 65536){
                        leg.destination_port = p;
                        meaningfulChange = true;
                    }
                }
                if(leg.destination_port === undefined && typeof cur.destination_port === "number" && cur.destination_port > 0){
                    leg.destination_port = cur.destination_port;
                }
                // Only reachable when the device never gave us an active
                // snapshot for this leg — we cannot invent the missing half.
                if(leg.destination_ip === undefined || leg.destination_port === undefined){
                    incompleteLegs.push(l.index);
                }
                patch.transport_params[l.index] = leg;
            });
            if(incompleteLegs.length > 0){
                SyncLog.log("warn", "nmos", "setFlowMulticast " + senderId + ": leg(s) " + incompleteLegs.join(", ") +
                    " go out without the full destination_ip/destination_port pair — no IS-05 active snapshot to complete them from.");
            }

            // Last-line-of-defence: never send a PATCH that changes nothing.
            // Such a no-op causes the reconcile loop to fire forever because
            // nothing on the device changes.
            if(!meaningfulChange){
                SyncLog.log("warn", "nmos", "Refusing to send empty setFlowMulticast PATCH for " + senderId + " (no destination_ip / destination_port).");
                return false;
            }

            

            let patchHref = "";
            {
                try{
                    let result:any = await this.viaDevice("IS-05", sender.device_id, controlHrefs, (href)=>{
                        patchHref = joinHref(href, "single/senders/" + senderId + "/staged");
                        return axios.patch(patchHref, patch, deviceRequest(30000));
                    });
                    SyncLog.log("success", "nmos", "Successfully set multicast: "+senderId, {href:patchHref, data:patch, status:result?.status, response:result?.data});


                    setTimeout(()=>{
                        this.getSenderActive("senders", {path:senderId, post:sender});
                        this.getSenderManifestData("senders", {path:senderId, post:sender});
                    },1000);

                    // The sender's destination IP/port just changed. Any
                    // receiver currently subscribed to it has the OLD
                    // multicast in its IS-05 active transport_params and
                    // would silently stop receiving. We can optionally
                    // reconnect them so they pick up the new manifest.
                    //
                    // Gated by `settings.reconnectReceiversOnSenderChange`
                    // (default true). The caller can force the reconnect by
                    // setting `data._forceReconnect = true` — used by the
                    // "Reallocate from pool" sweep when Auto-Allocation is
                    // toggled on, where receivers must follow no matter what.
                    let forceReconnect = !!(data && data._forceReconnect);
                    let cfg = (this.settings && this.settings.reconnectReceiversOnSenderChange !== false);
                    if(forceReconnect || cfg){
                        setTimeout(()=>{
                            try{
                                if(CrosspointAbstraction.instance){
                                    CrosspointAbstraction.instance.reconnectReceiversOfSender(senderId);
                                }
                            }catch(e){}
                        }, 2000);
                    }


                    return true;
                }catch(e:any){
                    if(allUnreachable(e)){
                        SyncLog.log("error", "nmos", "Sender "+senderId+": Connection API unreachable.", {controlHrefs, tried:e.tried, patch});
                    }else if(axios.isAxiosError(e)){
                        SyncLog.log("error", "nmos", "Sender "+senderId+" "+failedBecause(e.response?.status, e.response?.data, e.code),{controlHrefs,failedControl:patchHref,patch, status:e.response?.status, error:e.response?.data, message:e.message});
                    }
                    return false;
                }
            }
        }catch(e){

        }
        return false;
    }


    /**
     * Ensure the given sender has a Multicast Lease and that its active IS-05
     * transport_params reflect the lease's addresses. Called after every
     * senderActiveData refresh. Idempotent and safe to call repeatedly.
     *
     * `forceReconnect` propagates through to setFlowMulticast so any
     * resulting PATCH triggers receiver reconnects regardless of the
     * `reconnectReceiversOnSenderChange` setting.
     */
    /**
     * Force-refresh the IS-05 `single/senders/<id>/active` snapshot of one
     * sender. Used when the lease manager has a fresh lease for a sender
     * but the cached `senderActiveData` is missing or stale — without this
     * we'd silently wait for the next NMOS WS event to arrive, which may
     * never happen for senders that haven't changed any IS-04 field.
     *
     * Returns true if the active data was successfully updated.
     */
    private async refreshSenderActive(senderId:string, topic = "Multicast Lease"): Promise<boolean> {
        try{
            let sender = this.nmosState.senders[senderId];
            if(!sender){ return false; }
            let device = this.nmosState.devices[sender.device_id];
            if(!device || !Array.isArray(device.controls)){ return false; }
            // Every IS-05 version the device offers, newest first (QSC and
            // other newer devices advertise v1.1 only); an older version is
            // asked when a newer one fails.
            let newest = true;
            for(let t of SR_CTRL_TYPES){
                let hrefs:string[] = device.controls
                    .filter((c:any)=>c && c.type === t.type && typeof c.href === "string")
                    .map((c:any)=>c.href);
                if(hrefs.length == 0){ continue; }
                // The newest version shares the remembered href with every
                // other IS-05 request; an older one keeps its own.
                const api = newest ? "IS-05" : "IS-05 " + t.version;
                newest = false;
                try{
                    let response:any = await this.viaDevice(api, sender.device_id, hrefs,
                        (href)=>axios.get(joinHref(href, "single/senders/" + senderId + "/active/"), deviceRequest(10000)));
                    this.nmosState.senderActiveData[senderId] = response.data;
                    return true;
                }catch(e:any){
                    SyncLog.log("warn", topic, "refreshSenderActive failed for " + senderId + " via " + t.type + ": " + (e?.message || e));
                    // Don't return — try the other version before giving up
                }
            }
        }catch(e){}
        return false;
    }

    /** Retry the lease of a sender that waited for its bitrate (Multicast
     *  DHCP pools by bandwidth); the server calls it on state changes. */
    public retryLease(senderId:string){
        try{ this.reconcileSenderWithLease(senderId); }catch(e){}
    }

    /**
     * A sender whose new format calls for another pool (bitrateMoves): after
     * the format has settled for POOL_SETTLE_MS -- a device may pass through
     * several flows on the way -- its lease moves there and the sender is
     * patched to the new pair. Its receivers follow whatever the Setup
     * switch says: the move is ours, they must not lose the stream to it.
     */
    public followPoolLater(senderId:string){
        const t = this.poolFollow.get(senderId);
        if(t){ clearTimeout(t); }
        this.poolFollow.set(senderId, setTimeout(()=>{
            this.poolFollow.delete(senderId);
            try{
                const manager = MulticastLeaseManager.instance;
                const sender = this.nmosState.senders[senderId];
                if(!manager || !sender || !usesMulticastLease(sender)){ return; }
                if(manager.moveToPool(senderId)){ this.reconcileSenderWithLease(senderId, true); }
            }catch(e){}
        }, POOL_SETTLE_MS));
    }
    private poolFollow: Map<string, any> = new Map();

    /**
     * "0.0.0.0" typed as a sender's multicast (sender window, Details): its
     * lease goes back to the pool and it is moved to a new pair at once.
     * Connected receivers follow as after any other change of the address
     * (Setup: reconnect receivers on sender change). "" = done or waiting
     * for the sender; otherwise why not.
     */
    public renewSenderLease(senderId:string): string {
        const manager = MulticastLeaseManager.instance;
        if(!manager || !manager.isEnabled()){
            return RENEW_ADDRESS + " draws a new address from the multicast pool, and Multicast DHCP is off.";
        }
        const sender = this.nmosState.senders[senderId];
        if(!sender){ return "Sender not available in NMOS."; }
        if(!usesMulticastLease(sender)){ return "This sender takes no address from the multicast pool."; }
        const old = manager.renewLease(senderId);
        this.reconcileSenderWithLease(senderId, false, true);
        const now = manager.getLease(senderId);
        const pair = (l:any) => l ? l.primaryIp + " / " + l.secondaryIp : "none";
        SyncLog.log("info", "Multicast Lease", "Renewed sender " + senderId + ": " + pair(old) + " → " +
            (now ? pair(now) : (sender.subscription?.active ? "waiting for a free pair or its bitrate" : "when it is switched on")) + ".");
        if(!now && sender.subscription?.active && !manager.getSendersWaitingForBitrate().includes(senderId)){
            return "Its pool has no free address. It keeps the one it has.";
        }
        return "";
    }

    private reconcileSenderWithLease(senderId:string, forceReconnect:boolean = false, now:boolean = forceReconnect){
        let manager = MulticastLeaseManager.instance;
        if(!manager){ return; }

        // Hard guard: when Multicast DHCP is OFF the server must NEVER touch
        // any sender's multicast addresses, even for senders that still have
        // a lease in memory from a previous on-period. ensureLease() returns
        // existing leases regardless of the enabled flag (so the inventory
        // and stats stay readable), so we need this explicit check here.
        if(!manager.isEnabled()){ return; }

        let sender = this.nmosState.senders[senderId];
        if(!sender){ return; }
        if(!usesMulticastLease(sender)){
            // A lease taken before non-RTP senders were passed over blocks
            // its pair for good; return it.
            if(manager.getLease(senderId)){ manager.releaseLeases([senderId]); }
            return;
        }
        let flow:any = this.nmosState.flows[sender.flow_id];
        if(!flow){ return; }
        let source:any = this.nmosState.sources[flow.source_id];

        let mediaType:string = flow.media_type || "";
        let channels:number = 0;
        try{
            if(source && Array.isArray(source.channels)){
                channels = source.channels.length;
            }
        }catch(e){}

        let deviceLabel = "";
        let nodeId = "";
        try{
            let dev = this.nmosState.devices[sender.device_id];
            if(dev){ deviceLabel = dev.label || ""; nodeId = dev.node_id || ""; }
        }catch(e){}

        // Reuse the active port if known (most senders default to 5004)
        let port = 5004;
        try{
            let active:any = (this.nmosState as any).senderActiveData?.[senderId];
            if(active && Array.isArray(active.transport_params) && active.transport_params.length > 0){
                let tp = active.transport_params[0];
                if(tp && typeof tp.destination_port === "number" && tp.destination_port > 0){
                    port = tp.destination_port;
                }
            }
        }catch(e){}

        let isActive = !!(sender.subscription && sender.subscription.active);
        let hadLeaseBefore = !!manager.getLease(senderId);
        let lease = manager.ensureLease({ senderId, mediaType, channels, deviceLabel, nodeId, port, isActive });
        if(!lease){ return; }

        // Compare lease against current active transport_params
        let active:any = (this.nmosState as any).senderActiveData?.[senderId];
        if(!active || !Array.isArray(active.transport_params)){
            // We have a (possibly fresh) lease but no IS-05 active snapshot
            // yet — common when a sender just transitioned to active and we
            // got the IS-04 event before the IS-05 GET landed, OR when an
            // earlier IS-05 fetch failed silently. Trigger a fresh fetch and
            // recurse so the PATCH actually goes out instead of getting
            // stuck waiting for the next external trigger.
            if(!hadLeaseBefore || now){
                try{
                    this.refreshSenderActive(senderId).then((ok:boolean)=>{
                        if(ok){
                            try{ this.reconcileSenderWithLease(senderId, forceReconnect, now); }catch(e){}
                        }
                    }).catch(()=>{});
                }catch(e){}
            }
            return;
        }

        let legs:any[] = [];
        let target:string[] = [];
        active.transport_params.forEach((tp:any, idx:number)=>{
            // Effective IP honours manual overrides — if the user set one,
            // we reconcile towards that; otherwise to the reserved address.
            let desiredIp = manager.getEffectiveIp(senderId, idx);
            // Skip the leg entirely when we have nothing valid to push —
            // prevents an infinite reconcile loop with empty destination_ip
            // PATCHes if a lease somehow ended up with an empty IP.
            if(!desiredIp || typeof desiredIp !== "string"){ return; }
            target.push(idx + "=" + desiredIp + ":" + lease.port);

            let needIp   = (tp && tp.destination_ip !== desiredIp);
            let needPort = (tp && typeof tp.destination_port === "number" && tp.destination_port !== lease.port);
            if(needIp || needPort){
                let legUpdate:any = { index: idx };
                if(needIp){   legUpdate.multicast = desiredIp; }
                if(needPort){ legUpdate.port = lease.port; }
                legs.push(legUpdate);
            }
        });

        if(legs.length === 0){
            this.leaseRetry.inSync(senderId);
            return;
        }
        // Paced (leaseRetry): a device that refuses the PATCH, or takes it and
        // does not apply it, leaves /active as it was, and every refresh of
        // it lands here again. Only a renewal skips the wait.
        const key = target.join(",");
        const at = Date.now();
        if(!this.leaseRetry.mayTry(senderId, key, at, now).ok){ return; }
        const attempt = this.leaseRetry.begin(senderId, key, at);
        SyncLog.log("info", "Multicast Lease", "Reconciling sender " + senderId + " to lease addresses" +
            (attempt > 1 ? " (attempt " + attempt + ")" : "") + ".", {legs});
        // The PATCH triggers another getSenderActive, which lands here again
        // and finds no diff (inSync) — or the same one, which then waits.
        this.setFlowMulticast(senderId, { legs, _forceReconnect: forceReconnect }).then((ok:boolean)=>{
            const next = this.leaseRetry.end(senderId);
            if(!ok && next > 0){
                SyncLog.log("warning", "Multicast Lease", "Sender " + senderId + " did not take its lease address (attempt " + attempt +
                    "); no new try for " + Math.round((next - Date.now()) / 1000) + " s.");
            }
        }).catch(()=>{ this.leaseRetry.end(senderId); });
    }


    private getOne(hrefList: string[]) {
        return new Promise((resolve, reject) => {
            let promises = [];
            hrefList.forEach((href) => {
                promises.push(axios.get(href));
                axios.get(href).then(response=>{
                
                }).catch(e=>{
                    // TODO Logging
                    //console.log(e)
                });
            });
            
            Promise.any(promises)
                .then((response) => {
                    resolve(response);
                })
                .catch((error) => {
                    // TODO: Logging
                    //console.log(error);
                    reject(error);
                });
        });
    }
}

interface Connection {
    subscription: any;
    ws: WebSocket;
}

interface NmosRegistry {
    ip: string;
    port: number;
    domain: string;
    priority: number;
    source: "mdns" | "dnssd" | "static";
}

interface ConnectionList {
    [name: string]: Connection;
}

interface CrosspointList {
    [name: string]: any;
}
export interface CrosspointState {
    [name: string]: CrosspointList;
}



interface CrosspointSender {
    name:string;
    type:string;
    resolution:string;
}



