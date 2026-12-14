/* 
    NMOS Crosspoint
    Copyright (C) 2021 Johannes Grieb
*/


const fs = require("fs");
const path = require("path");

// Build-version string for the UI's Setup page. Single source of truth is
// server/package.json — bump the version there for each release and the
// number shows up in the Setup header automatically. Compiled to
// dist/server.js, so we walk one directory up to find package.json.
let CROSSPOINT_VERSION = "unknown";
try{
    CROSSPOINT_VERSION = require(path.join(__dirname, "..", "package.json")).version || "unknown";
}catch(e){}

import {MdnsService} from "./lib/mdnsService"

import { SyncLog } from "./lib/syncLog";


import { NmosRegistryConnector } from "./lib/nmosConnector";
import { WebsocketClient } from "./lib/SyncServer/websocketClient";

import { WebsocketSyncServer } from "./lib/SyncServer/websocketSyncServer";
import { CrosspointAbstraction } from "./lib/crosspointAbstraction";
import { SyncObject } from "./lib/SyncServer/syncObject";
import { parseSettings } from "./lib/parseSettings";
import { MulticastLeaseManager } from "./lib/multicastLeaseManager";
import { normalisePoolDefs, validatePools, poolName } from "./lib/multicastPools";
import { DdnsService } from "./lib/ddnsService";
import { AudioMonitorService } from "./lib/audioMonitor";
import { senderActivationAllowed } from "./lib/senderActivation";
import { Bcp008Monitor } from "./lib/bcp008Monitor";
import { ProbeGateway } from "./lib/probeGateway";
import { NmosNodeApi } from "./lib/NmosNode/NmosNodeApi";
import { NmosNodeRegistration } from "./lib/NmosNode/NmosNodeRegistration";
import { devicesFromInput, registrationFromInput, normaliseRegistration } from "./lib/virtualDevices";
import { OidcSignIn, parseOidcConfig, mountOidcRoutes, testProvider } from "./lib/oidc";
import { ssoView, ssoBlockFromInput, sameSignIn } from "./lib/ssoSettings";
import { listenAddress } from "./lib/listenAddress";
import { GatewayManager } from "./lib/gateway/gatewayManager";
import { GATEWAY_FIRST_PORT, gatewayProblem } from "./lib/gateway/gatewayModel";




const uiConfig = {
    "disabledModules":{
        "core":[]
    }
};


const log = new SyncLog();
SyncLog.log("info", "Process", "Server Startup.");

let settings: any = {};
try {
    let rawFile = fs.readFileSync("./config/settings.json");
    let tempSettings = JSON.parse(rawFile);
    settings = parseSettings(tempSettings);
    // Persist whatever parseSettings minted or normalised (probe token,
    // virtual-sender UUIDs) — those identifiers must survive restarts, and
    // waiting for the next Setup save would lose them on a plain reboot.
    try{
        let serialised = JSON.stringify(settings, null, 4);
        if(serialised !== rawFile.toString()){
            fs.writeFileSync("./config/settings.json", serialised);
            SyncLog.log("info", "Settings", "Self-seeded ./config/settings.json (new fields normalised at startup).");
        }
    }catch(e:any){
        // Loud on purpose: when this write fails (read-only or missing
        // config mount) the minted identifiers — probe token, virtual
        // sender UUIDs — change on EVERY restart and probes stop
        // authenticating after each update.
        SyncLog.log("error", "Settings", "Could not persist ./config/settings.json — minted identifiers (probe token!) will change on every restart. Check the config volume mount (container path /nmos-crosspoint/server/config). " + (e?.message || e));
    }
} catch (e) {
    SyncLog.log("error", "Settings", "Error while reading file: ./config/settings.json", e);
    SyncLog.log("error", "Settings", "Can not run without Configuration...");
    process.exit();
}

if(settings.hasOwnProperty("logOutput")){
    log.setOutput(settings.logOutput);
}

let serverPort = 80;
let serverAddress = "0.0.0.0";

let modDisabled:string[]=[];

let mdns = new MdnsService(settings);
try{
    if(settings.hasOwnProperty("disabledModules") && settings.disabledModules.hasOwnProperty("core")){
        uiConfig.disabledModules.core = settings.disabledModules.core;
        settings.core.forEach((m)=>{
            let name = ""+m;
            modDisabled.push(name);
        });
    }
}catch(e){}

try{
    if(settings.hasOwnProperty('server') && settings.server.hasOwnProperty('port')){
        let serverPortTemp = parseInt(settings.server.port);
        if(serverPortTemp > 0 && serverPortTemp < 65536){
            serverPort = serverPortTemp;
        }else{
            throw new Error("Settings server port not a usable number.")
        }
    }else{
        throw new Error("Settings server port not a usable number.")
    }
}catch(e){
    SyncLog.log("error", "Settings", "Can not read Server Port from settings. Default to "+serverPort+".", e);
}

{
    const listen = listenAddress(settings?.server?.address);
    serverAddress = listen.address;
    if(listen.problem){
        SyncLog.log("error", "Settings", listen.problem + ". Listening on every interface (" + serverAddress + ").");
    }
}

// Make the server.port available to NmosNodeApi (used to build the
// advertised manifest_href). settings.server may not have it explicitly set.
if(!settings.server || typeof settings.server !== "object") settings.server = {};
settings.server.port = serverPort;

// Construct the virtual NMOS Node API BEFORE the WebSocket server so we can
// mount its routes via the init() hook. Registration (POST to registry +
// heartbeat) happens further down once the registry connector exists.
const nmosNodeApi = new NmosNodeApi(settings);

let users:any = null;
try {
    let rawFile = fs.readFileSync("./config/users.json");
    users = JSON.parse(rawFile);
} catch (e) {
    SyncLog.log("error", "Server", "Error while reading file: ./config/users.json", e);
}
// Single sign-on: Setup switches it on, off or to another provider while the
// server runs, so the sign-in paths always ask for the current one.
let oidc: OidcSignIn | null = null;

WebsocketSyncServer.init(serverAddress, serverPort, (app:any) => {
    // Mount /x-nmos/... routes BEFORE the SPA-fallback so the registry and
    // any controller can query our virtual Node directly. Doing this in the
    // init callback guarantees the routes are registered between the static
    // middleware and the `/*` index.html fallback.
    nmosNodeApi.mount(app);
    mountOidcRoutes(app, () => oidc);
});
let server = WebsocketSyncServer.getInstance();
if(users){
    server.relaodAuthData(users);
}
// What everyone signed in may know about single sign-on: on or off, with
// which provider, how many are signed in with it. The settings themselves
// are for admins only (route "ssoConfig").
function ssoStatus(){
    return {
        enabled: !!oidc,
        label: oidc ? oidc.config.label : "",
        issuer: oidc ? oidc.config.issuer : "",
        sessions: oidc ? oidc.sessionCount() : 0,
    };
}
const ssoStatusSync: SyncObject = new SyncObject("ssoStatus", ssoStatus());
server.addSyncObject("ssoStatus", "global", ssoStatusSync);
function publishSsoStatus(){
    try{ ssoStatusSync.setState(ssoStatus()); }catch(e){}
}

server.identify = (request:any) => oidc ? oidc.identify(request) : null;
/** Switches single sign-on to the `oidc` block given (null: off). The SSO
 *  sessions of the one before end, so a right taken away does not live on. */
function applySso(block:any){
    const cfg = parseOidcConfig(block);
    const had = oidc;
    oidc = cfg ? new OidcSignIn(cfg) : null;
    server.oidcLogin = oidc ? { label: oidc.config.label } : null;
    if(oidc){
        // A sync connection lives no longer than its session.
        oidc.onLogout = (id) => server.closeClients((c) => c.sessionId === id);
        oidc.onSessionsChanged = () => publishSsoStatus();
        SyncLog.log("info", "OIDC", "Sign-in with " + cfg!.issuer + " as client " + cfg!.clientId);
    }else if(had){
        SyncLog.log("info", "OIDC", "Single sign-on switched off.");
    }
    if(had){ server.closeClients((c) => c.sessionId !== ""); }
    publishSsoStatus();
}
applySso(users?.oidc);
setInterval(() => {
    if(oidc){
        const o = oidc;
        o.prune();
        server.closeClients((c) => c.sessionId !== "" && !o.isActive(c.sessionId));
    }
    publishSsoStatus();
}, 60 * 1000);


const crosspoint = new CrosspointAbstraction(settings);
const nmosConnector = new NmosRegistryConnector(settings);
const multicastLeaseManager = new MulticastLeaseManager(settings);
const ddnsService = new DdnsService();
try { ddnsService.setSettings(settings.ddns); } catch (e) {}

// Audio monitor: IGMP-joins a sender's multicast on demand, transcodes the
// PCM to Opus and streams it to the browser via WebRTC. Feature-gated by
// settings.audioMonitor.enabled (Setup page).
const audioMonitor = new AudioMonitorService();
// Multicast probe gateway: companion containers (crosspoint_probe) on
// media-network hosts connect to ws://<this server>/probe and forward
// multicast RTP as unicast, so this container needs no multicast access.
// The audio monitor prefers a connected probe over a local IGMP join.
const probeGateway = new ProbeGateway((settings.probe && typeof settings.probe.token === "string") ? settings.probe.token : "");
server.addSyncObject("probeState", "global", probeGateway.syncProbes);
// Snap-disconnect: when the browser's WebSocket drops (tab closed, network
// gone), tear down that client's audio listeners immediately — IGMP-leave +
// PeerConnection close without waiting ~30 s for the DTLS timeout.
try{
    server.onClientDisconnect.push((c) => {
        try{ audioMonitor.dropWsClient(c).catch(()=>{}); }catch(e){}
    });
}catch(e){}

// Register the virtual NMOS Node with the configured registry. Slight delay
// so the registry-side subscriptions in NmosRegistryConnector have a chance
// to come up first — that way, the registry's WS push reflecting our own
// just-registered Node lands cleanly in nmosState without racing.
const nmosNodeRegistration = new NmosNodeRegistration(settings);
// "The registry above" without a static one: the Registration API the
// network announces (not the Query API the crosspoint reads from).
nmosNodeRegistration.registrationSource = () => NmosRegistryConnector.instance?.currentRegistrationApi() || null;
// Without a registry (peer-to-peer) the virtual Node's resources go
// straight into our own state; every change of them passes here.
nmosNodeRegistration.onLocalChange = () => { try{ NmosRegistryConnector.instance?.p2p?.localChanged(); }catch(e){} };
setTimeout(async () => {
    try {
        // Ask the kernel which local IP it would use to reach the registry
        // (handles multi-homed / routed setups correctly without forcing
        // the operator to configure virtualNode.advertiseHost). The sync
        // subnet-match fallback inside NmosNodeApi covers same-VLAN setups
        // until this completes.
        await nmosNodeApi.detectAdvertiseHostAsync();
    } catch (e) {}
    try { nmosNodeRegistration.start(); } catch (e:any) {
        SyncLog.log("error", "NMOS Node", "Initial registration failed: " + (e?.message || e));
    }
}, 2000);

// Gateways: chosen senders mirrored as devices into other registries, one
// Node per target registry on a port of its own (gateway/gatewayManager.ts).
const gatewayManager = new GatewayManager(settings, () => nmosNodeApi.advertiseHost(), () => serverAddress);
const gatewaysSync: SyncObject = new SyncObject("gateways", { gateways: [] });
gatewayManager.onStatus = () => {
    try{ gatewaysSync.setState({ gateways: gatewayManager.status() }); }catch(e){}
};
setTimeout(() => {
    gatewayManager.setSettings(settings).catch((e:any) => SyncLog.log("error", "Gateway", "Start failed: " + (e?.message || e)));
}, 2500);

// Hook into the live registry switch: tear down our registration on the
// old registry, then re-register on the new one. NmosRegistryConnector
// already calls `reconnectStaticRegistries()` on a settings change — we
// piggy-back via an onRegistrySwitched callback to keep coupling minimal.
let _originalReconnect = (NmosRegistryConnector.instance as any)?.reconnectStaticRegistries?.bind(NmosRegistryConnector.instance);
if (_originalReconnect && NmosRegistryConnector.instance) {
    (NmosRegistryConnector.instance as any).reconnectStaticRegistries = async function() {
        try { await nmosNodeRegistration.stop(); } catch (e) {}
        _originalReconnect();
        // Give the new registry's WS subscription a tick to connect before
        // we POST our resources, so the registry's incoming PUTs find a
        // ready receiver. Re-run advertiseHost detection because the new
        // registry might live on a different subnet / interface.
        setTimeout(async () => {
            try {
                nmosNodeApi.setSettings(settings);
                await nmosNodeApi.detectAdvertiseHostAsync();
            } catch (e) {}
            try { nmosNodeRegistration.start(); } catch (e:any) {
                SyncLog.log("error", "NMOS Node", "Re-registration on new registry failed: " + (e?.message || e));
            }
        }, 2000);
    };
}

// Inventory of currently-pushed DNS entries, exposed to the Setup page.
function getDnsPushedSnapshot() {
    return {
        entries: ddnsService.getPushedEntries(),
        updatedAt: new Date().toISOString()
    };
}
const dnsPushedSync: SyncObject = new SyncObject("dnsPushed", getDnsPushedSnapshot());
ddnsService.setOnChange(() => {
    try { dnsPushedSync.setState(getDnsPushedSnapshot()); } catch (e) {}
});

// Build a fast { senderUuid → bitrate } map from the enriched crosspoint
// state. Crosspoint flow ids are namespaced as "nmos_<uuid>"; lease keys are
// raw UUIDs — hence the slice.
function buildBitrateIndex(): { [uuid: string]: any } {
    let out: { [uuid: string]: any } = {};
    try {
        let devs: any[] = (crosspoint.crosspointState && Array.isArray(crosspoint.crosspointState.devices))
            ? crosspoint.crosspointState.devices : [];
        for (let d of devs) {
            if (!d || !d.senders) continue;
            for (let type of Object.keys(d.senders)) {
                let arr = d.senders[type];
                if (!Array.isArray(arr)) continue;
                for (let s of arr) {
                    if (!s || typeof s.id !== "string") continue;
                    if (!s.id.startsWith("nmos_")) continue;
                    out[s.id.slice(5)] = s.bitrate;
                }
            }
        }
    } catch (e) {}
    return out;
}

// Each lease gets:
//   liveStatus — "active" / "inactive" / "missing", looked up from the live
//                NMOS sender table (subscription.active flag).
//   bitrate    — pulled from the enriched crosspoint state so the Setup
//                inventory shows the same value as the Details page.
// The Setup-page UI used to derive both fields client-side; doing it on the
// server keeps the multicastLeases sync object self-contained.
// Bitrate per sender UUID from the crosspoint state, rebuilt on every state
// update; the lease manager picks a sender's pool by it.
let bitrateIndex: { [uuid: string]: any } = {};
multicastLeaseManager.setBitrateProvider((senderId: string) => bitrateIndex[senderId]);

function getMulticastLeaseSnapshot() {
    let raw = multicastLeaseManager.getAllLeases();
    let nmosSenders: any = null;
    try {
        if (NmosRegistryConnector.instance) {
            nmosSenders = (NmosRegistryConnector.instance as any).nmosState?.senders;
        }
    } catch (e) {}
    let bitrateByUuid = bitrateIndex;
    let enriched: any = {};
    for (let id in raw) {
        let l = raw[id];
        if (!l) continue;
        let liveStatus: "active" | "inactive" | "missing" = "missing";
        try {
            let s = nmosSenders ? nmosSenders[id] : null;
            if (s) {
                liveStatus = (s.subscription && s.subscription.active) ? "active" : "inactive";
            }
        } catch (e) {}
        // pool = where the lease lies, wantPool = where the sender's
        // bitrate says it belongs (Multicast DHCP pools by bandwidth).
        enriched[id] = Object.assign({}, l, {
            liveStatus,
            bitrate: bitrateByUuid[id]
        }, multicastLeaseManager.poolInfo(id) || {});
    }
    return {
        leases: enriched,
        stats: multicastLeaseManager.getStats(),
        updatedAt: new Date().toISOString()
    };
}
const multicastLeasesSync: SyncObject = new SyncObject("multicastLeases", getMulticastLeaseSnapshot());

// Change-detection for the lease snapshot. The snapshot carries an
// `updatedAt` timestamp, so a naive setState on every crosspoint tick would
// ALWAYS produce a non-empty JSON-patch (the timestamp differs) and
// broadcast it to every client that has the Setup page open — up to 10×/s
// of useless deep-clone + diff + WebSocket traffic. We compare the
// meaningful payload (leases + stats, WITHOUT updatedAt) against the last
// published version and skip the publish entirely when nothing changed.
let lastLeasePayload = "";
function publishLeaseSnapshotIfChanged() {
    try {
        let snap = getMulticastLeaseSnapshot();
        let payload = JSON.stringify({ leases: snap.leases, stats: snap.stats });
        if (payload === lastLeasePayload) return;
        lastLeasePayload = payload;
        multicastLeasesSync.setState(snap);
    } catch (e) {}
}

multicastLeaseManager.setOnChange(() => {
    publishLeaseSnapshotIfChanged();
});

// The lease snapshot's liveStatus + bitrate are sourced from the crosspoint
// state, so we need to republish whenever that state changes (e.g. a sender
// becomes active or its bitrate is recomputed). The lease manager itself
// doesn't see these transitions. publishLeaseSnapshotIfChanged makes this
// a no-op unless something lease-visible actually changed.
try {
    crosspoint.onStateUpdated = () => {
        bitrateIndex = buildBitrateIndex();
        // Gateways follow every change of the senders they mirror.
        try { gatewayManager.update((NmosRegistryConnector.instance as any)?.nmosState); } catch (e) {}
        // Leases that waited for a sender's bitrate (pools by bandwidth).
        try {
            for (const id of multicastLeaseManager.getSendersWaitingForBitrate()) {
                if (bitrateIndex[id] !== undefined && NmosRegistryConnector.instance) {
                    NmosRegistryConnector.instance.retryLease(id);
                }
            }
        } catch (e) {}
        // A sender whose format changed so that it belongs in another pool.
        try {
            for (const id of multicastLeaseManager.bitrateMoves()) {
                if (NmosRegistryConnector.instance) NmosRegistryConnector.instance.followPoolLater(id);
            }
        } catch (e) {}
        publishLeaseSnapshotIfChanged();
    };
} catch (e) {}

// Make the allocator collision-aware against live NMOS senders: when picking
// a fresh pair, the manager will also skip any IP currently advertised in any
// sender's IS-05 active transport_params (including senders without a lease).
multicastLeaseManager.setExternalIpsProvider((excludeSenderId: string) => {
    try {
        if (NmosRegistryConnector.instance) {
            return NmosRegistryConnector.instance.getActiveSenderIps(excludeSenderId);
        }
    } catch (e) {}
    return new Set<string>();
});

// No periodic sweep — the NMOS registry's WebSocket subscription on /senders
// already pushes us an update whenever a sender's IS-04 resource (incl. its
// subscription.active flag) changes, which is what we use to trigger the
// per-sender reconcile. The only place we still invoke sweepAllSenders is
// once on the user toggling Auto-Allocation ON, so any pre-existing senders
// that haven't had a websocket update since then get their lease.




server.addSyncObject("log","global",log);

server.addSyncObject("nmos","global",nmosConnector.syncNmos);
server.addSyncObject("nmosConnectionState","global",nmosConnector.syncConnectionState);

server.addSyncObject("crosspoint","global",crosspoint.syncCrosspoint);
server.addSyncObject("eventState","global",crosspoint.syncEvents);


const uiConfigSync: SyncObject = new SyncObject("uiconfig", uiConfig);
server.addSyncObject("uiconfig","public",uiConfigSync);


// ----- Editable setup config exposed to the UI -----
// Currently this exposes the first NMOS registry entry plus the
// "acceptable GMID" hint used in the Details view. The values are mirrored
// into settings.json so they survive a restart; the in-memory settings of a
// running server are only partially updated, hence the restartRequired flag.
function getSetupConfigState() {
    let registry = { ip:"", port:80 };
    try{
        if(Array.isArray(settings.staticNmosRegistries) && settings.staticNmosRegistries.length > 0){
            let r = settings.staticNmosRegistries[0] || {};
            registry.ip = (typeof r.ip === "string") ? r.ip : "";
            let p = parseInt(""+r.port);
            registry.port = (!isNaN(p) && p > 0 && p < 65536) ? p : 80;
        }
    }catch(e){}
    let vendorProfiles:any[] = [];
    try{
        if(Array.isArray(settings.vendorProfiles)){
            vendorProfiles = settings.vendorProfiles.map((v:any) => ({...v}));
        }
    }catch(e){}
    let virtualSenders:any[] = [];
    try{
        if(Array.isArray(settings.virtualSenders)){
            virtualSenders = settings.virtualSenders.map((v:any) => ({
                id: v.id, name: v.name || "", sdp: v.sdp || "",
                senderId: v.senderId || "",
                deviceId: v.deviceId || "",
                // Why the SDP could not be published, else "".
                error: (v.senderId && nmosNodeApi?.lastError?.[v.senderId]) || ""
            }));
        }
    }catch(e){}
    let virtualDevices:any[] = [];
    try{
        if(Array.isArray(settings.virtualDevices)){
            virtualDevices = settings.virtualDevices.map((d:any) => ({
                id: d.id, name: d.name || "",
                senders: virtualSenders.filter((v:any) => v.deviceId === d.id).length
            }));
        }
    }catch(e){}
    let multicastRange:string = (typeof settings.multicastRange === "string") ? settings.multicastRange : "";
    let multicastPools = Array.isArray(settings.multicastPools) ? settings.multicastPools : [];
    let multicastDefaultPoolName = (typeof settings.multicastDefaultPoolName === "string") ? settings.multicastDefaultPoolName : "";
    let autoMulticast = {
        enabled: !!(settings.autoMulticast && settings.autoMulticast.enabled),
        // `!== false` default no longer fits — `false` is now the default,
        // so the UI gets exactly what's persisted.
        reconnectReceiversOnSenderChange: !!settings.reconnectReceiversOnSenderChange
    };
    let autoActivateInactiveSender = !!settings.autoActivateInactiveSender;
    let allowSenderActivation = senderActivationAllowed(settings);
    let multicastStats = (MulticastLeaseManager.instance
        ? MulticastLeaseManager.instance.getStats()
        : { pool:{used:0,total:0}, audio:{used:0,total:0}, video:{used:0,total:0} });

    // DDNS settings (RFC 2136) — the TSIG secret is never sent back to the
    // client. `keySecretSet` lets the UI show a placeholder so the user
    // knows a secret is configured without leaking the actual value.
    let ddnsCfg:any = (settings.ddns && typeof settings.ddns === "object") ? settings.ddns : {};
    let ddns = {
        enabled:      !!ddnsCfg.enabled,
        server:       (typeof ddnsCfg.server === "string") ? ddnsCfg.server : "",
        port:         (typeof ddnsCfg.port === "number") ? ddnsCfg.port : 53,
        zone:         (typeof ddnsCfg.zone === "string") ? ddnsCfg.zone : "",
        ttl:          (typeof ddnsCfg.ttl === "number") ? ddnsCfg.ttl : 300,
        keyName:      (typeof ddnsCfg.keyName === "string") ? ddnsCfg.keyName : "",
        keySecret:    "",
        keySecretSet: !!(typeof ddnsCfg.keySecret === "string" && ddnsCfg.keySecret.length > 0),
        keyAlgorithm: (typeof ddnsCfg.keyAlgorithm === "string" && ddnsCfg.keyAlgorithm) ? ddnsCfg.keyAlgorithm : "hmac-sha256",
    };

    // Auth snapshot — just the configured username(s) so the UI can show
    // "current login" in the change-credentials form. The password is NEVER
    // sent out; the client only knows whether one is set.
    let authUsers:string[] = [];
    try{
        if(users && users.users && typeof users.users === "object"){
            authUsers = Object.keys(users.users);
        }
    }catch(e){}

    // Virtual NMOS Node feature: master toggle the Setup page exposes,
    // plus the read-only nodeId so the Details page can detect which
    // crosspoint senders belong to our virtual device (and hide the
    // multicast-edit button for them — virtual senders are read-only over
    // IS-05, the IP comes straight from the operator-pasted SDP).
    let virtualNodeCfg = (settings.virtualNode && typeof settings.virtualNode === "object") ? settings.virtualNode : {};
    let virtualNode = {
        enabled:  virtualNodeCfg.enabled === true,
        deviceId: (typeof virtualNodeCfg.deviceId === "string") ? virtualNodeCfg.deviceId : "",
        nodeId:   (typeof virtualNodeCfg.nodeId   === "string") ? virtualNodeCfg.nodeId   : "",
        // Where it registers: "registry" (the static registry, else the
        // announced Registration API) or "custom" (a registration API of its own).
        registration: normaliseRegistration(virtualNodeCfg.registration),
        // The registry "registry" means, as "host:port"; "" while none.
        registryTarget: "",
        // How the registration went: off | none | registered | error.
        status: { target: "", state: "off", error: "", devices: 0, senders: 0 }
    };
    try{
        let base = nmosNodeRegistration?.registryBase({ mode: "registry", host: "", port: 0 }) || "";
        virtualNode.registryTarget = base.replace(/^http:\/\//, "");
        if(nmosNodeRegistration) virtualNode.status = { ...nmosNodeRegistration.status };
    }catch(e){}

    // BCP-008 status monitoring: master toggle (read-only IS-12 client).
    let bcp008Cfg = {
        enabled: !(settings.bcp008 && settings.bcp008.enabled === false)
    };

    // Registry discovery: unicast DNS-SD (default ON) with optional domain
    // override. A static registry IP always outranks discovered ones.
    let discoveryCfg:any = (settings.registryDiscovery && typeof settings.registryDiscovery === "object") ? settings.registryDiscovery : {};
    let registryDiscovery = {
        unicastDnssd: discoveryCfg.unicastDnssd !== false,
        domain: (typeof discoveryCfg.domain === "string") ? discoveryCfg.domain : "",
        peerToPeer: discoveryCfg.peerToPeer !== false
    };

    // Audio monitor: master toggle for the headphone button on the
    // Details page (WebRTC listen-in on audio senders).
    let audioMonitorCfg = {
        enabled: !!(settings.audioMonitor && settings.audioMonitor.enabled)
    };

    // IS-07 Event & Tally monitor: read the event senders' current values.
    let eventMonitorCfg = {
        enabled: !!(settings.eventMonitor && settings.eventMonitor.enabled)
    };

    return {
        registry,
        registryDiscovery,
        acceptableGmid: (typeof settings.acceptableGmid === "string") ? settings.acceptableGmid : "",
        vendorProfiles,
        virtualSenders,
        virtualDevices,
        virtualNode,
        audioMonitor: audioMonitorCfg,
        eventMonitor: eventMonitorCfg,
        bcp008: bcp008Cfg,
        multicastRange,
        multicastPools,
        multicastDefaultPoolName,
        autoMulticast,
        autoActivateInactiveSender,
        allowSenderActivation,
        multicastStats,
        ddns,
        auth: { users: authUsers },
        restartRequired: false,
        // Build version (from server/package.json). UI renders it in the
        // Setup page header so the operator can tell deploys apart at a
        // glance.
        version: CROSSPOINT_VERSION
    };
}
const setupConfigSync: SyncObject = new SyncObject("setupConfig", getSetupConfigState());
// The virtual Node's registration status is shown on the Setup page.
nmosNodeRegistration.onStatus = () => {
    try{ setupConfigSync.setState(getSetupConfigState()); }catch(e){}
};
// Signed-in users only: it shows registry, vendor profiles, virtual sender
// SDPs and DDNS details, nothing for a browser that has not logged in.
server.addSyncObject("setupConfig","global",setupConfigSync);
server.addSyncObject("gateways","global",gatewaysSync);

// Refresh the setupConfig SyncObject when the crosspoint abstraction
// renames a virtual sender (alias change on the Details page). Keeps the
// Setup-page form in sync with the actually-stored name without
// requiring a reload.
try{
    crosspoint.onVirtualSendersChange = () => {
        try{ setupConfigSync.setState(getSetupConfigState()); }catch(e){}
        // Also re-register the renamed sender with the registry so other
        // controllers see the new label without waiting for the next
        // settings.json round-trip.
        try{
            nmosNodeApi.setSettings(settings);
            nmosNodeRegistration.setSettings(settings);
            nmosNodeRegistration.syncResources().catch(()=>{});
        }catch(e){}
    };
}catch(e){}


/**
 * Walk every NMOS node and pair it with the display name we want to push
 * to DNS. If any crosspoint device that belongs to this node has been
 * given a user alias, that alias wins; otherwise we use the node label.
 *
 * Returns an array of `{nodeId, displayName, ip}` ready for
 * DdnsService.scheduleNodePush / syncAll.
 */
function collectDnsPushNodes(): { nodeId:string, displayName:string, ip:string }[] {
    let out: { nodeId:string, displayName:string, ip:string }[] = [];
    try{
        let nc = NmosRegistryConnector.instance;
        if(!nc) return out;
        // The NmosRegistryConnector keeps the authoritative state in a private
        // field; the SyncObject's `state` is just a publishable copy of the
        // same object. Cast through `any` to read it without changing the
        // class's public surface.
        let nmos:any = (nc as any).nmosState;
        if(!nmos || !nmos.nodes) return out;

        // Build a map nodeId → preferred alias (first crosspoint device whose
        // alias was customised by the user). Handles both nmos_<deviceId>
        // direct devices and nmosgrp_<hash> grouphint groups.
        let aliasByNode: { [nodeId:string]: string } = {};
        try{
            // crosspointState is updated on every worker tick.
            let xpDevices = (crosspoint.crosspointState && Array.isArray(crosspoint.crosspointState.devices))
                          ? crosspoint.crosspointState.devices : [];
            if(Array.isArray(xpDevices)){
                for(let xd of xpDevices){
                    if(!xd || typeof xd.id !== "string") continue;
                    let alias = (typeof xd.alias === "string") ? xd.alias : "";
                    let name  = (typeof xd.name  === "string") ? xd.name  : "";
                    if(!alias || alias === name) continue;  // not user-customised

                    let xdNodeId = "";
                    if(xd.id.startsWith("nmos_")){
                        let devId = xd.id.slice(5);
                        let dev:any = nmos.devices?.[devId];
                        if(dev && dev.node_id) xdNodeId = dev.node_id;
                    }else if(xd.id.startsWith("nmosgrp_")){
                        for(let type of Object.keys(xd.senders || {})){
                            for(let s of (xd.senders[type] || [])){
                                if(!s || typeof s.id !== "string") continue;
                                if(!s.id.startsWith("nmos_")) continue;
                                let sender:any = nmos.senders?.[s.id.slice(5)];
                                if(sender && sender.device_id){
                                    let dev:any = nmos.devices?.[sender.device_id];
                                    if(dev && dev.node_id){ xdNodeId = dev.node_id; }
                                    break;
                                }
                            }
                            if(xdNodeId) break;
                        }
                    }

                    if(xdNodeId && !aliasByNode[xdNodeId]){
                        aliasByNode[xdNodeId] = alias;
                    }
                }
            }
        }catch(e){}

        for(let nodeId in nmos.nodes){
            let n:any = nmos.nodes[nodeId];
            if(!n) continue;
            let ip = "";
            try{
                if(typeof n.href === "string" && n.href){
                    ip = new URL(n.href).hostname;
                }
            }catch(e){}
            if(!ip) continue;
            let displayName = aliasByNode[nodeId] || n.label || "";
            if(!displayName) continue;
            out.push({ nodeId, displayName, ip });
        }
    }catch(e){}
    return out;
}

server.addSyncObject("multicastLeases","global",multicastLeasesSync);
server.addSyncObject("dnsPushed","global",dnsPushedSync);

// Release a single multicast lease from the Setup page inventory. The
// allocated pair goes back into the pool; the next call to ensureLease
// for that sender (e.g. when reconcile fires again) will allocate a fresh
// pair if auto-allocation is enabled.
server.addRoute("POST", "releaseLease","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let sid = (postData && typeof postData.senderId === "string") ? postData.senderId.trim() : "";
            if(!sid){
                reject({message:"missing senderId"});
                return;
            }
            multicastLeaseManager.releaseLeases([sid]);
            resolve({message:200, data:{ released: sid }});
        }catch(e:any){
            reject({message: (e && e.message) ? e.message : "releaseLease failed"});
        }
    });
});

// Release every multicast lease in one shot. Active senders that still need
// a lease and have auto-allocation enabled will get a fresh pair allocated
// on the next reconcile cycle — same path as releasing a single lease.
server.addRoute("POST", "releaseAllLeases","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let ids = Object.keys(multicastLeaseManager.getAllLeases());
            if(ids.length === 0){
                resolve({message:200, data:{ released: 0 }});
                return;
            }
            multicastLeaseManager.releaseLeases(ids);
            SyncLog.log("info", "Multicast Lease", "Released ALL " + ids.length + " leases via UI.");
            resolve({message:200, data:{ released: ids.length }});
        }catch(e:any){
            reject({message: (e && e.message) ? e.message : "releaseAllLeases failed"});
        }
    });
});

server.addRoute("POST", "setupConfig","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let next = getSetupConfigState();

            // Apply incoming changes (only known fields)
            if(postData && typeof postData === "object"){
                if(postData.registry && typeof postData.registry === "object"){
                    if(typeof postData.registry.ip === "string"){
                        next.registry.ip = postData.registry.ip.trim();
                    }
                    if(postData.registry.port !== undefined){
                        let p = parseInt(""+postData.registry.port);
                        if(!isNaN(p) && p > 0 && p < 65536){
                            next.registry.port = p;
                        }
                    }
                }
                if(postData.registryDiscovery && typeof postData.registryDiscovery === "object"){
                    if(typeof postData.registryDiscovery.unicastDnssd === "boolean"){
                        next.registryDiscovery.unicastDnssd = postData.registryDiscovery.unicastDnssd;
                    }
                    if(typeof postData.registryDiscovery.domain === "string"){
                        next.registryDiscovery.domain = postData.registryDiscovery.domain.trim().replace(/\.+$/, "");
                    }
                    if(typeof postData.registryDiscovery.peerToPeer === "boolean"){
                        next.registryDiscovery.peerToPeer = postData.registryDiscovery.peerToPeer;
                    }
                }
                if(typeof postData.acceptableGmid === "string"){
                    next.acceptableGmid = postData.acceptableGmid.trim().toUpperCase();
                }
                if(typeof postData.multicastRange === "string"){
                    let cidrRe = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/;
                    let v = postData.multicastRange.trim();
                    if(cidrRe.test(v)){
                        next.multicastRange = v;
                    }
                }
                // Pools by bandwidth: checked together with the default pool
                // (no overlaps, one pool per limit) before anything is applied.
                if(typeof postData.multicastDefaultPoolName === "string"){
                    next.multicastDefaultPoolName = poolName(postData.multicastDefaultPoolName);
                }
                if(Array.isArray(postData.multicastPools)){
                    let defs = normalisePoolDefs(postData.multicastPools);
                    let errs = validatePools(next.multicastRange, defs, next.multicastDefaultPoolName);
                    if(errs.length > 0){
                        // error.section: the Setup page opens that section.
                        reject({message: "Multicast DHCP: " + errs.join(" "), error: {section: "multicast"}});
                        return;
                    }
                    next.multicastPools = defs;
                }
                if(postData.autoMulticast && typeof postData.autoMulticast === "object"){
                    if(typeof postData.autoMulticast.enabled === "boolean"){
                        next.autoMulticast.enabled = postData.autoMulticast.enabled;
                    }
                    // Accept the new name; tolerate the old one for backwards compat.
                    if(typeof postData.autoMulticast.reconnectReceiversOnSenderChange === "boolean"){
                        next.autoMulticast.reconnectReceiversOnSenderChange = postData.autoMulticast.reconnectReceiversOnSenderChange;
                    }else if(typeof postData.autoMulticast.reconnectReceiversOnMulticastChange === "boolean"){
                        next.autoMulticast.reconnectReceiversOnSenderChange = postData.autoMulticast.reconnectReceiversOnMulticastChange;
                    }
                }
                if(typeof postData.autoActivateInactiveSender === "boolean"){
                    next.autoActivateInactiveSender = postData.autoActivateInactiveSender;
                }
                if(typeof postData.allowSenderActivation === "boolean"){
                    next.allowSenderActivation = postData.allowSenderActivation;
                }
                if(postData.ddns && typeof postData.ddns === "object"){
                    let d = postData.ddns;
                    if(typeof d.enabled === "boolean"){ next.ddns.enabled = d.enabled; }
                    if(typeof d.server === "string"){ next.ddns.server = d.server.trim(); }
                    if(d.port !== undefined){
                        let p = parseInt(""+d.port);
                        if(!isNaN(p) && p > 0 && p < 65536){ next.ddns.port = p; }
                    }
                    if(typeof d.zone === "string"){ next.ddns.zone = d.zone.trim().replace(/\.+$/, ""); }
                    if(d.ttl !== undefined){
                        let t = parseInt(""+d.ttl);
                        if(!isNaN(t) && t > 0){ next.ddns.ttl = t; }
                    }
                    if(typeof d.keyName === "string"){ next.ddns.keyName = d.keyName.trim().replace(/\.+$/, ""); }
                    // Empty/undefined keySecret means "keep the existing one"
                    // — we never send the real value out, so the UI couldn't
                    // round-trip it on save. Any non-empty string replaces it.
                    if(typeof d.keySecret === "string" && d.keySecret.length > 0){
                        next.ddns.keySecret = d.keySecret.trim();
                        next.ddns.keySecretSet = true;
                    }
                    // "none" = unsigned RFC 2136 updates (server authorises
                    // by source IP instead of a TSIG key).
                    if(typeof d.keyAlgorithm === "string" && ["hmac-sha256","hmac-sha512","hmac-sha1","hmac-md5","none"].includes(d.keyAlgorithm)){
                        next.ddns.keyAlgorithm = d.keyAlgorithm;
                    }
                }
                if(Array.isArray(postData.vendorProfiles)){
                    next.vendorProfiles = postData.vendorProfiles
                        .filter((v:any) => v && typeof v === "object")
                        .map((v:any) => {
                            let port = parseInt(""+v.port);
                            if(isNaN(port) || port <= 0 || port > 65535){ port = 80; }
                            let protocol = (""+v.protocol).toLowerCase();
                            if(protocol !== "http" && protocol !== "https"){ protocol = "http"; }
                            let path = (typeof v.path === "string" && v.path) ? v.path : "/";
                            if(!path.startsWith("/")){ path = "/" + path; }
                            let labels = "";
                            if(typeof v.labels === "string"){ labels = v.labels; }
                            else if(typeof v.labelContains === "string"){ labels = v.labelContains; }
                            return {
                                id: (typeof v.id === "string" && v.id) ? v.id : ("v_" + Math.random().toString(36).slice(2,8)),
                                name: (typeof v.name === "string") ? v.name : "",
                                labels,
                                protocol,
                                port,
                                path
                            };
                        });
                }
                // The virtual devices. The page names each by `key` (its id,
                // or a "new:…" key for one just added); ids are minted here.
                let deviceKeyToId: {[key:string]:string} | null = null;
                if(Array.isArray(postData.virtualDevices)){
                    let r = devicesFromInput(postData.virtualDevices, settings.virtualDevices || [], () => require("crypto").randomUUID());
                    next.virtualDevices = r.devices;
                    deviceKeyToId = r.keyToId;
                }
                if(Array.isArray(postData.virtualSenders)){
                    // Preserve the existing sender/flow/source ids keyed by
                    // the editor `id` so an edit-and-save doesn't churn the
                    // UUIDs and break any currently-connected receivers.
                    let prevById: {[id:string]:any} = {};
                    try{
                        if(Array.isArray(settings.virtualSenders)){
                            for(let v of settings.virtualSenders){
                                if(v && typeof v.id === "string") prevById[v.id] = v;
                            }
                        }
                    }catch(e){}
                    next.virtualSenders = postData.virtualSenders
                        .filter((v:any) => v && typeof v === "object")
                        .map((v:any) => {
                            let id = (typeof v.id === "string" && v.id) ? v.id : ("vs_" + Math.random().toString(36).slice(2,10));
                            let prev = prevById[id] || {};
                            let senderId = (typeof v.senderId === "string" && /^[a-f0-9-]{36}$/i.test(v.senderId))
                                ? v.senderId
                                : (prev.senderId || "");  // parseSettings will mint one if still ""
                            // Its device, by the page's key; without one
                            // parseSettings puts it on the first device.
                            let key = (typeof v.deviceKey === "string") ? v.deviceKey : "";
                            let deviceId = deviceKeyToId ? (deviceKeyToId[key] || "") : (prev.deviceId || "");
                            return {
                                id,
                                name: (typeof v.name === "string") ? v.name.trim() : "",
                                sdp:  (typeof v.sdp === "string") ? v.sdp : "",
                                senderId,
                                sourceId: prev.sourceId || "",
                                flowId:   prev.flowId || "",
                                deviceId
                            };
                        });
                }
                if(postData.virtualNode && typeof postData.virtualNode === "object" && typeof postData.virtualNode.enabled === "boolean"){
                    // getSetupConfigState always seeds next.virtualNode with
                    // { enabled, deviceId, nodeId, registration } — we only
                    // take the enable flag and the registration target here.
                    if(next.virtualNode){
                        next.virtualNode.enabled = postData.virtualNode.enabled;
                        if(postData.virtualNode.registration && typeof postData.virtualNode.registration === "object"){
                            // Checked while it is in use; switched off, the
                            // hidden fields are kept as they are.
                            if(postData.virtualNode.enabled){
                                try{ next.virtualNode.registration = registrationFromInput(postData.virtualNode.registration); }
                                catch(e:any){ reject({message: e.message, error: {section: "virtual"}}); return; }
                            }else{
                                next.virtualNode.registration = normaliseRegistration(postData.virtualNode.registration);
                            }
                        }
                    }
                }
                if(postData.bcp008 && typeof postData.bcp008 === "object" && typeof postData.bcp008.enabled === "boolean"){
                    next.bcp008 = { enabled: postData.bcp008.enabled };
                }
                if(postData.eventMonitor && typeof postData.eventMonitor === "object" && typeof postData.eventMonitor.enabled === "boolean"){
                    next.eventMonitor = { enabled: postData.eventMonitor.enabled };
                }
                if(postData.audioMonitor && typeof postData.audioMonitor === "object" && typeof postData.audioMonitor.enabled === "boolean"){
                    if(next.audioMonitor){
                        next.audioMonitor.enabled = postData.audioMonitor.enabled;
                    }
                }
            }

            // Reflect into the in-memory settings object
            if(!Array.isArray(settings.staticNmosRegistries) || settings.staticNmosRegistries.length === 0){
                settings.staticNmosRegistries = [{ip:"", port:80, priority:10, domain:""}];
            }
            let firstChanged = false;
            if(settings.staticNmosRegistries[0].ip !== next.registry.ip){
                settings.staticNmosRegistries[0].ip = next.registry.ip;
                firstChanged = true;
            }
            if(settings.staticNmosRegistries[0].port !== next.registry.port){
                settings.staticNmosRegistries[0].port = next.registry.port;
                firstChanged = true;
            }
            // Registry discovery settings — a change re-runs the whole
            // cascade below (same live path as a registry IP change).
            let prevDiscovery = (settings.registryDiscovery && typeof settings.registryDiscovery === "object") ? settings.registryDiscovery : {};
            let discoveryChanged =
                (prevDiscovery.unicastDnssd !== false) !== next.registryDiscovery.unicastDnssd ||
                (prevDiscovery.domain || "") !== next.registryDiscovery.domain;
            // Peer-to-peer on/off needs no reconnect: it only decides
            // whether the Nodes are read while no registry is connected.
            let peerToPeerChanged = (prevDiscovery.peerToPeer !== false) !== next.registryDiscovery.peerToPeer;
            if(discoveryChanged || peerToPeerChanged){
                settings.registryDiscovery = {
                    unicastDnssd: next.registryDiscovery.unicastDnssd,
                    domain: next.registryDiscovery.domain,
                    peerToPeer: next.registryDiscovery.peerToPeer
                };
            }
            if(peerToPeerChanged){
                try{ NmosRegistryConnector.instance?.updateSyncConnectionState(); }catch(e){}
            }
            let prevAcceptableGmid = settings.acceptableGmid || "";
            settings.acceptableGmid = next.acceptableGmid;
            settings.vendorProfiles = next.vendorProfiles;

            // Track whether anything that affects our published IS-04 Node
            // changed (virtual senders, acceptable GMID for the clock entry,
            // the master enable toggle). If yes, rebuild + re-POST below.
            let virtualSendersChanged = Array.isArray(next.virtualSenders) || Array.isArray(next.virtualDevices);
            let gmidChanged           = prevAcceptableGmid !== settings.acceptableGmid;
            let prevVirtualEnabled    = !!(settings.virtualNode && settings.virtualNode.enabled === true);
            let nextVirtualEnabled    = (next.virtualNode && typeof next.virtualNode.enabled === "boolean")
                                            ? next.virtualNode.enabled
                                            : prevVirtualEnabled;
            let virtualToggleChanged  = prevVirtualEnabled !== nextVirtualEnabled;

            if(virtualToggleChanged){
                if(!settings.virtualNode) settings.virtualNode = {};
                settings.virtualNode.enabled = nextVirtualEnabled;
            }
            // Another registration target: the next sync moves the
            // resources there (deleted at the old one first).
            let registrationChanged = false;
            if(next.virtualNode?.registration){
                if(!settings.virtualNode) settings.virtualNode = {};
                registrationChanged = JSON.stringify(normaliseRegistration(settings.virtualNode.registration)) !== JSON.stringify(next.virtualNode.registration);
                settings.virtualNode.registration = next.virtualNode.registration;
            }

            if(virtualSendersChanged){
                if(Array.isArray(next.virtualSenders)) settings.virtualSenders = next.virtualSenders;
                if(Array.isArray(next.virtualDevices)) settings.virtualDevices = next.virtualDevices;
                // Re-run the parse step on just this slice so any missing
                // senderId / sourceId / flowId UUIDs get minted, each sender
                // lands on an existing device and the schema stays
                // self-healing (same logic as boot-time read).
                try{
                    let tmp:any = {
                        virtualSenders: settings.virtualSenders,
                        virtualDevices: settings.virtualDevices,
                        virtualNode: { ...settings.virtualNode }
                    };
                    parseSettings(tmp);
                    settings.virtualSenders = tmp.virtualSenders;
                    settings.virtualDevices = tmp.virtualDevices;
                }catch(e){}
                // Notify the crosspoint abstraction so the worker's
                // virtualSenders mirror stays current (used by the alias-
                // rename round-trip; the worker no longer materialises a
                // synthetic device).
                try{ crosspoint.setVirtualSenders(settings.virtualSenders); }catch(e){}
            }

            // Master toggle transitions take precedence over re-sync: when
            // turning the feature off we DELETE everything from the registry;
            // when turning it on we POST it all from scratch. Both reset the
            // tracking sets inside NmosNodeRegistration.
            if(virtualToggleChanged){
                try{ nmosNodeApi.setSettings(settings); }catch(e){}
                try{ nmosNodeRegistration.setSettings(settings); }catch(e){}
                if(nextVirtualEnabled){
                    // off → on: register from scratch.
                    nmosNodeRegistration.start().catch(()=>{});
                }else{
                    // on → off: deregister and stop heartbeat.
                    nmosNodeRegistration.stop().catch(()=>{});
                }
            }else if(virtualSendersChanged || gmidChanged || registrationChanged){
                // Rebuild the IS-04 / IS-05 record cache from the new
                // settings (virtual senders' SDPs and the acceptable GMID
                // both feed into the Node + Sender records) and re-POST
                // everything so the registry sees the change.
                try{
                    nmosNodeApi.setSettings(settings);
                    nmosNodeRegistration.setSettings(settings);
                    nmosNodeRegistration.syncResources().catch(()=>{});
                }catch(e:any){
                    SyncLog.log("warn", "NMOS Node", "Could not re-sync to registry: " + (e?.message || e));
                }
            }
            // Track whether the multicast pool CIDR changed — the UI sends
            // the same Adopt-vs-Renew choice for that case, so we need a
            // flag to fan out the corresponding sweep below.
            let prevMulticastRange = (typeof settings.multicastRange === "string") ? settings.multicastRange : "";
            let multicastRangeChanged = false;
            if(typeof next.multicastRange === "string" && next.multicastRange){
                if(prevMulticastRange !== next.multicastRange){
                    multicastRangeChanged = true;
                }
                settings.multicastRange = next.multicastRange;
            }
            let multicastPoolsChanged = false;
            if(typeof next.multicastDefaultPoolName === "string"){
                settings.multicastDefaultPoolName = next.multicastDefaultPoolName;
            }
            if(Array.isArray(next.multicastPools)){
                if(JSON.stringify(next.multicastPools) !== JSON.stringify(settings.multicastPools || [])){
                    multicastPoolsChanged = true;
                }
                settings.multicastPools = next.multicastPools;
            }
            if(multicastRangeChanged || multicastPoolsChanged){
                // Forget the "pool full" warnings: the pools are new.
                try{ multicastLeaseManager.setSettings(settings); }catch(e){}
            }
            let autoMulticastWasEnabled = !!(settings.autoMulticast && settings.autoMulticast.enabled);
            settings.autoMulticast = { enabled: !!next.autoMulticast.enabled };
            settings.reconnectReceiversOnSenderChange = !!next.autoMulticast.reconnectReceiversOnSenderChange;
            settings.autoActivateInactiveSender = !!next.autoActivateInactiveSender;
            // Live: the pages show or hide the buttons with the next state.
            if(senderActivationAllowed(settings) !== (next.allowSenderActivation !== false)){
                settings.allowSenderActivation = next.allowSenderActivation !== false;
                crosspoint.settingsChanged();
            }

            // Audio monitor toggle. When the operator just turned the feature
            // OFF, tear down any active producers immediately — don't wait
            // for the UI to unsubscribe its listeners.
            let audioMonWas = !!(settings.audioMonitor && settings.audioMonitor.enabled);
            settings.audioMonitor = { enabled: !!(next.audioMonitor && next.audioMonitor.enabled) };
            if(audioMonWas && !settings.audioMonitor.enabled){
                try{ audioMonitor.shutdownAll().catch(()=>{}); }catch(e){}
            }
            // IS-07 Event & Tally monitor. Live-apply: opens or closes the
            // WebSocket and MQTT connections without a restart.
            if(next.eventMonitor && typeof next.eventMonitor.enabled === "boolean"){
                settings.eventMonitor = { enabled: next.eventMonitor.enabled };
                try{ crosspoint.setEventMonitor(next.eventMonitor.enabled); }catch(e){}
            }
            // BCP-008 status monitoring. Live-apply: tears down /
            // re-establishes the IS-12 connections without a restart.
            if(next.bcp008 && typeof next.bcp008.enabled === "boolean"){
                settings.bcp008 = { enabled: next.bcp008.enabled };
                try{ Bcp008Monitor.instance?.setEnabled(next.bcp008.enabled); }catch(e){}
            }
            // Strip the obsolete in-memory field too so the next settings.json
            // write doesn't carry it forward.
            if(settings.hasOwnProperty("reconnectReceiversOnMulticastChange")){
                delete settings.reconnectReceiversOnMulticastChange;
            }
            try{
                if(MulticastLeaseManager.instance){
                    MulticastLeaseManager.instance.setSettings(settings);
                }
            }catch(e){}

            // ----- DDNS settings (RFC 2136) -----
            // Preserve the existing TSIG secret if the form sent us an empty one.
            let prevKeySecret = (settings.ddns && typeof settings.ddns.keySecret === "string") ? settings.ddns.keySecret : "";
            let newKeySecret = next.ddns.keySecret || prevKeySecret;
            settings.ddns = {
                enabled:      !!next.ddns.enabled,
                server:       next.ddns.server,
                port:         next.ddns.port,
                zone:         next.ddns.zone,
                ttl:          next.ddns.ttl,
                keyName:      next.ddns.keyName,
                keySecret:    newKeySecret,
                keyAlgorithm: next.ddns.keyAlgorithm,
            };
            try{
                if(DdnsService.instance){
                    DdnsService.instance.setSettings(settings.ddns);
                }
            }catch(e){}
            // Adopt-vs-Renew sweep. Fires in two cases:
            //   1) Auto-Allocation just got switched ON.
            //   2) Auto-Allocation is on and the operator picked a new
            //      multicast CIDR — current leases may be outside the new
            //      range, so we offer the same choice.
            // `adoptOnEnable`:
            //   true  → keep each sender's current IP as its lease (no PATCH,
            //           no stream interruption);
            //   false → force everyone onto a fresh pool address (disruptive).
            let needSweep =
                (!autoMulticastWasEnabled && settings.autoMulticast.enabled) ||
                (settings.autoMulticast.enabled && multicastRangeChanged);
            // Changed pools alone re-sort only on an explicit "Renew from
            // Pool"; without a choice (an older UI) every lease stays.
            let choice = postData && postData.autoMulticast ? postData.autoMulticast.adoptOnEnable : undefined;
            if(!needSweep && settings.autoMulticast.enabled && multicastPoolsChanged && typeof choice === "boolean"){
                needSweep = true;
            }
            if(needSweep){
                try{
                    if(NmosRegistryConnector.instance){
                        let adopt = !!(postData && postData.autoMulticast && postData.autoMulticast.adoptOnEnable === true);
                        if(adopt){
                            NmosRegistryConnector.instance.adoptCurrentSenderIPs();
                        }else{
                            NmosRegistryConnector.instance.sweepAllSenders();
                        }
                    }
                }catch(e){}
            }

            // If DDNS was just enabled (or any field changed while enabled),
            // push every currently known NMOS node so the user doesn't have
            // to wait for a node-update event to see records appear.
            try{
                if(settings.ddns.enabled && DdnsService.instance){
                    let nodes = collectDnsPushNodes();
                    if(nodes.length > 0){
                        DdnsService.instance.syncAll(nodes).catch(()=>{});
                    }
                }
            }catch(e){}

            // Persist to settings.json
            try{
                fs.writeFileSync("./config/settings.json", JSON.stringify(settings, null, 4));
                SyncLog.log("info", "Settings", "Updated ./config/settings.json from setup page.");
            }catch(e:any){
                SyncLog.log("error", "Settings", "Failed to write ./config/settings.json: " + e.message);
                reject({message:"Could not write settings.json: " + e.message});
                return;
            }

            // Refresh stats after the manager has the new settings
            try{
                if(MulticastLeaseManager.instance){
                    next.multicastStats = MulticastLeaseManager.instance.getStats();
                }
            }catch(e){}

            // Scrub the TSIG secret from the response — the version of
            // `next` we built above carries the cleartext secret the user
            // just typed, which must never make it back over the wire. The
            // canonical "what the UI is allowed to see" shape comes from
            // getSetupConfigState() (keySecret is always "" there).
            try{
                let safeDdns = getSetupConfigState().ddns;
                next.ddns = safeDdns;
            }catch(e){}

            // A registry change is hot-applied: tear down every active query
            // API WebSocket and re-subscribe to the new IP/port. The NMOS
            // SyncObject is reset along the way so the UI doesn't keep cards
            // for devices that belong to the old registry.
            if(firstChanged || discoveryChanged){
                try{
                    if(NmosRegistryConnector.instance){
                        NmosRegistryConnector.instance.reconnectStaticRegistries();
                    }
                }catch(e:any){
                    SyncLog.log("error", "NMOS Settings", "Live registry switch failed: " + (e?.message || e));
                }
            }
            // Restart no longer required — keep the field for back-compat
            // with older UIs but always report false from here on.
            next.restartRequired = false;
            // The virtual Node as stored: ids minted, senders on devices.
            try{
                let fresh = getSetupConfigState();
                next.virtualSenders = fresh.virtualSenders;
                next.virtualDevices = fresh.virtualDevices;
                next.virtualNode = fresh.virtualNode;
            }catch(e){}
            setupConfigSync.setState(next);

            resolve({message:200, data:next});
        }catch(e:any){
            reject({message: "setupConfig failed: " + e.message});
        }
    });
});





// ----- Change admin credentials -----
// The auth model stores `sha256(plaintextPassword)` in users.json (see
// `users.json` and websocketClient.processAuth). The client only ever
// knows that hash too — never the plaintext password as stored on disk.
// So this route accepts:
//   currentUsername     — the user being modified (must equal client.user)
//   currentPasswordHash — sha256(currentPlaintext) computed in the browser
//   newUsername         — optional rename; if "" or unchanged, no rename
//   newPasswordHash     — sha256(newPlaintext); if "" the password is kept
// We refuse if the caller isn't logged in (`__noAuth`), or if they try to
// edit a different user than they're authenticated as. After the rename
// the user will be auto-logged-out — their stored hash no longer matches.
// Single sign-on settings, admins only (built-in permission "admin"). The
// client secret never goes back to the page.
server.addRoute("GET", "ssoConfig","admin", (client: WebsocketClient, query:string[], postData: any) => {
    return Promise.resolve({ data: ssoView(users?.oidc, users) });
});
server.addRoute("POST", "ssoConfig","admin", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        let block:any;
        try{
            block = ssoBlockFromInput(postData, users?.oidc, users);
        }catch(e:any){
            reject({ status: 400, message: e?.message || "Invalid single sign-on settings.", error: { section: "sso" } });
            return;
        }
        if(!users){ reject({ message: "No users.json loaded." }); return; }
        const before = users.oidc;
        const changed = !sameSignIn(before, block);
        users.oidc = block;
        try{
            let tmp = "./config/users.json.tmp";
            fs.writeFileSync(tmp, JSON.stringify(users, null, 4));
            fs.renameSync(tmp, "./config/users.json");
        }catch(e:any){
            users.oidc = before;
            SyncLog.log("error", "Settings", "Failed to write ./config/users.json: " + e.message);
            reject({ message: "Could not write users.json: " + e.message });
            return;
        }
        SyncLog.log("info", "Settings", "Single sign-on settings saved by " + client.user + (block.enabled ? " (on, " + block.issuer + ")." : " (off)."));
        if(changed){ applySso(block); }
        resolve({ data: ssoView(users.oidc, users) });
    });
});
server.addRoute("POST", "ssoTest","admin", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        const issuer = (typeof postData?.issuer === "string") ? postData.issuer.trim() : "";
        if(!issuer){ reject({ status: 400, message: "Enter the issuer URL first." }); return; }
        testProvider(issuer)
            .then((text) => resolve({ data: { ok: true, message: text } }))
            .catch((e:any) => reject({ status: 502, message: e?.message || "The provider did not answer." }));
    });
});

server.addRoute("POST", "changeCredentials","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            if(!client || !client.user || client.user === "__noAuth"){
                reject({message:"Not authenticated."});
                return;
            }
            let curUser = (postData && typeof postData.currentUsername === "string") ? postData.currentUsername.trim() : "";
            let curHash = (postData && typeof postData.currentPasswordHash === "string") ? postData.currentPasswordHash.trim().toLowerCase() : "";
            let newUser = (postData && typeof postData.newUsername === "string") ? postData.newUsername.trim() : "";
            let newHash = (postData && typeof postData.newPasswordHash === "string") ? postData.newPasswordHash.trim().toLowerCase() : "";

            if(!curUser){ reject({message:"Current username is required."}); return; }
            if(curUser !== client.user){
                reject({message:"You can only change the credentials of your own account."});
                return;
            }
            if(!users || !users.users || typeof users.users !== "object" || !users.users[curUser]){
                reject({message:"User not found."});
                return;
            }
            let stored = users.users[curUser];
            let storedPass = (typeof stored.password === "string") ? stored.password.toLowerCase() : "";
            if(!storedPass || storedPass !== curHash){
                reject({message:"Current password is wrong."});
                return;
            }
            // Validate the optional new username
            if(newUser && newUser !== curUser){
                if(!/^[A-Za-z0-9_.-]{1,64}$/.test(newUser)){
                    reject({message:"New username must be 1-64 characters: letters, digits, _ . -"});
                    return;
                }
                if(users.users.hasOwnProperty(newUser)){
                    reject({message:"That username already exists."});
                    return;
                }
            }
            if(newHash){
                if(!/^[a-f0-9]{64}$/.test(newHash)){
                    reject({message:"New password hash malformed."});
                    return;
                }
            }
            // Apply: rename (preserves groups), then optionally update password.
            let finalUser = (newUser && newUser !== curUser) ? newUser : curUser;
            if(finalUser !== curUser){
                users.users[finalUser] = { ...stored };
                delete users.users[curUser];
            }
            if(newHash){
                users.users[finalUser].password = newHash;
            }
            // Persist users.json (atomic-ish — write temp then rename).
            try{
                let tmp = "./config/users.json.tmp";
                fs.writeFileSync(tmp, JSON.stringify(users, null, 4));
                fs.renameSync(tmp, "./config/users.json");
                SyncLog.log("info", "Settings", "Updated ./config/users.json (credentials change for "+curUser+(finalUser!==curUser?" → "+finalUser:"")+").");
            }catch(e:any){
                SyncLog.log("error", "Settings", "Failed to write ./config/users.json: " + e.message);
                reject({message:"Could not write users.json: " + e.message});
                return;
            }
            // Hot-reload the in-memory auth table so the next auth attempt
            // (after the client re-logs-in) is checked against the new data.
            try{ server.relaodAuthData(users); }catch(e){}

            // Refresh the setupConfig SyncObject so the username field
            // updates everywhere immediately.
            try{ setupConfigSync.setState(getSetupConfigState()); }catch(e){}

            resolve({message:200, data:{ ok:true, username: finalUser, passwordChanged: !!newHash }});
        }catch(e:any){
            reject({message: "changeCredentials failed: " + (e?.message || e)});
        }
    });
});


// ----- Multicast lease export / import -----
server.addRoute("GET", "exportLeases","global", (client: WebsocketClient, query:string[]) => {
    return new Promise((resolve, reject) => {
        try{
            let data = MulticastLeaseManager.instance ? MulticastLeaseManager.instance.exportLeases() : {version:1, leases:{}};
            resolve({message:200, data});
        }catch(e:any){ reject({message: "exportLeases failed: " + e.message}); }
    });
});
server.addRoute("POST", "importLeases","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            if(!MulticastLeaseManager.instance){
                reject({message:"Lease manager not available"});
                return;
            }
            let result = MulticastLeaseManager.instance.importLeases(postData);
            // Republish stats
            try{
                let s = getSetupConfigState();
                setupConfigSync.setState(s);
            }catch(e){}
            resolve({message:200, data: result});
        }catch(e:any){
            reject({message:"importLeases failed: " + e.message});
        }
    });
});


server.addRoute("GET", "flowInfo","global" , (client: WebsocketClient, query:string[]) => {
    return new Promise((resolve, reject) => {
        let flowId = query[0];
        if(flowId){
            let flow = crosspoint.getFlowInfo(flowId);
            if(flow){
                resolve({message:200, data:flow});
            }else{
                reject("flow not found");
            }
        }else{
            reject("missing flow Id");
        }
        
    });
});

// ----- Gateways (Setup "Gateways", Details selection, device window) -----
function saveGateways(next: any[]): string {
    settings.gateways = GatewayManager.normalise(next);
    try{
        fs.writeFileSync("./config/settings.json", JSON.stringify(settings, null, 4));
    }catch(e:any){
        SyncLog.log("error", "Settings", "Failed to write ./config/settings.json: " + e.message);
        return "Could not write settings.json: " + e.message;
    }
    gatewayManager.setSettings(settings).catch(()=>{});
    return "";
}
function gatewayCopy(): any[] { return JSON.parse(JSON.stringify(settings.gateways || [])); }

server.addRoute("POST", "gatewaySave","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        const list = gatewayCopy();
        const port = (v:any) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0; };
        let g = list.find((x:any) => x.id === postData?.id);
        if(!g){
            const used = new Set(list.map((x:any) => x.port).concat([Number(settings?.server?.port)]));
            let free = GATEWAY_FIRST_PORT;
            while(used.has(free)) free++;
            g = { id: require("crypto").randomUUID(), name: "", enabled: false, registry: { host: "", port: 0 }, port: free, advertise: "", devices: [] };
            list.push(g);
        }
        if(typeof postData?.name === "string") g.name = postData.name;
        if(typeof postData?.enabled === "boolean") g.enabled = postData.enabled;
        if(postData?.registryHost !== undefined) g.registry.host = String(postData.registryHost || "").trim();
        if(postData?.registryPort !== undefined) g.registry.port = port(postData.registryPort);
        if(postData?.port !== undefined) g.port = port(postData.port);
        if(postData?.advertise !== undefined) g.advertise = String(postData.advertise || "").trim();
        const problem = gatewayProblem(GatewayManager.normalise([g])[0], Number(settings?.server?.port), GatewayManager.normalise(list));
        if(problem && g.enabled){
            return reject({ message: problem });
        }
        const err = saveGateways(list);
        if(err) return reject({ message: err });
        resolve({ message: 200, data: { id: g.id, problem } });
    });
});

server.addRoute("POST", "gatewayDelete","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        const list = gatewayCopy().filter((x:any) => x.id !== postData?.id);
        const err = saveGateways(list);
        err ? reject({ message: err }) : resolve({ message: 200, data: {} });
    });
});

// A device: name, gateway and the ordered senders with their labels. A
// device moved to another gateway keeps its id (its mirrors get new ones
// there, as they belong to that gateway's Node).
server.addRoute("POST", "gatewayDeviceSave","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        const list = gatewayCopy();
        const target = list.find((x:any) => x.id === postData?.gatewayId);
        if(!target) return reject({ message: "Gateway not found." });
        const id = (typeof postData?.id === "string" && postData.id) ? postData.id : require("crypto").randomUUID();
        const senders = Array.isArray(postData?.senders) ? postData.senders.map((x:any) => ({ origin: String(x?.origin || ""), label: String(x?.label || "") })) : [];
        const device = { id, name: String(postData?.name || "").trim() || "Device", senders };
        // In its place when it stays on the same gateway, else at the end of the new one.
        const at = (target.devices || []).findIndex((d:any) => d.id === id);
        for(const g of list) if(g !== target) g.devices = (g.devices || []).filter((d:any) => d.id !== id);
        if(at >= 0) target.devices[at] = device; else target.devices.push(device);
        const err = saveGateways(list);
        err ? reject({ message: err }) : resolve({ message: 200, data: { id } });
    });
});

server.addRoute("POST", "gatewayDeviceDelete","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        const list = gatewayCopy();
        for(const g of list) g.devices = (g.devices || []).filter((d:any) => d.id !== postData?.id);
        const err = saveGateways(list);
        err ? reject({ message: err }) : resolve({ message: 200, data: {} });
    });
});

server.addRoute("POST", "makeconnection","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .makeConnection(postData)
            .then((data) => resolve({message:200, data:data}))
            .catch((m) => reject(m));
    });
});

server.addRoute("POST", "changealias","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .changeAlias(postData.id, postData.alias)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});

// IS-08: read a device's Channel Map again.
server.addRoute("POST", "channelMapRead","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .readChannelMap("" + (postData?.id || ""))
            .then((m) => resolve(m))
            .catch((e:any) => reject({ message: e?.message || "IS-08 read failed" }));
    });
});

// IS-08 step 3: switch outputs of a device's Channel Map, in one activation.
// `outputs` maps output id → its channels; `output` + `channels` is one.
server.addRoute("POST", "channelMapTake","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .takeChannelMap("" + (postData?.id || ""), (postData?.outputs && typeof postData.outputs === "object")
                ? postData.outputs : { ["" + (postData?.output || "")]: postData?.channels })
            .then((m) => resolve(m))
            .catch((e:any) => reject({ message: e?.message || "IS-08 switch failed" }));
    });
});

// IS-13: set or reset a label on the device itself. `label` null = reset.
server.addRoute("POST", "annotate","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        const label = (postData?.label === null) ? null : ("" + (postData?.label ?? ""));
        crosspoint
            .annotate("" + (postData?.id || ""), label)
            .then((m) => resolve(m))
            .catch((e:any) => reject({ message: e?.message || "IS-13 annotation failed" }));
    });
});

// IS-13: description and user tags on the device itself. `reset` true
// resets them; otherwise { description, tags: [{ name, value }] } is what
// they should be, and only what differs is sent.
server.addRoute("POST", "annotateNotes","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        const wanted = postData?.reset === true ? null
            : { description: "" + (postData?.description ?? ""), tags: Array.isArray(postData?.tags) ? postData.tags : [] };
        crosspoint
            .annotateNotes("" + (postData?.id || ""), wanted)
            .then((m) => resolve(m))
            .catch((e:any) => reject({ message: e?.message || "IS-13 annotation failed" }));
    });
});

server.addRoute("POST", "enableFlow","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .enableFlow(postData.id, false)
            .then((data) => resolve({message:200, data:data}))
            .catch((m) => reject(m));
    });
});

server.addRoute("POST", "disableFlow","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .enableFlow(postData.id, true)
            .then((data) => resolve({message:200, data:data}))
            .catch((m) => reject(m));
    });
});

server.addRoute("POST", "enableReceiver","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .enableReceiver(postData.id, false)
            .then((data) => resolve({message:200, data:data}))
            .catch((m) => reject(m));
    });
});

server.addRoute("POST", "disableReceiver","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .enableReceiver(postData.id, true)
            .then((data) => resolve({message:200, data:data}))
            .catch((m) => reject(m));
    });
});


server.addRoute("POST", "setMulticast","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .setMulticast(postData.id, postData.data)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});





// ----- Audio Monitor (WebRTC listen-in on audio senders) -----
//
// One subscribe call per browser tab: opens (or reuses) a multicast UDP
// receiver on the server, returns a WebRTC SDP offer carrying an Opus
// audio track. The browser answers, exchanges trickled ICE, then plays
// the Opus stream through <audio>. Unsubscribe tears the consumer down;
// the producer's IGMP join is released when its last listener leaves.
//
// `listenerId` is `<wsClientId>:<browserUuid>` so the dropClient cleanup
// on disconnect can find every consumer that belonged to that tab.

server.addRoute("POST", "audioMonitorSubscribe","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            // Gate: feature must be enabled in Setup.
            if(!(settings.audioMonitor && settings.audioMonitor.enabled)){
                reject({message:"Audio monitor is disabled in Setup."});
                return;
            }
            let senderId   = (typeof postData?.senderId   === "string") ? postData.senderId   : "";
            let listenerId = (typeof postData?.listenerId === "string") ? postData.listenerId : "";
            let sdp        = (typeof postData?.sdp        === "string") ? postData.sdp        : "";
            if(!senderId || !listenerId || !sdp){
                reject({message:"audioMonitorSubscribe: senderId, listenerId and sdp are required"});
                return;
            }
            audioMonitor.subscribe({
                senderId, listenerId, sdp,
                channels: Array.isArray(postData?.channels) ? postData.channels : undefined,
                iface: (typeof postData?.iface === "string") ? postData.iface : undefined
            }).then((res:any) => {
                if(res && res.ok){
                    // Track which WS client owns this listener, so we
                    // can tear it down quickly on tab close.
                    try{ audioMonitor.registerListenerForClient(client, listenerId); }catch(e){}
                    resolve({message:200, data:{ offer: res.offer }});
                }else{
                    reject({message: res?.error || "audioMonitorSubscribe failed"});
                }
            }).catch((e:any) => reject({message: e?.message || "audioMonitorSubscribe error"}));
        }catch(e:any){ reject({message: e?.message || "audioMonitorSubscribe error"}); }
    });
});

server.addRoute("POST", "audioMonitorAnswer","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let listenerId = (typeof postData?.listenerId === "string") ? postData.listenerId : "";
            let answer     = postData?.answer;
            if(!listenerId || !answer){
                reject({message:"audioMonitorAnswer: listenerId and answer required"});
                return;
            }
            audioMonitor.answer(listenerId, answer).then((r:any) => {
                if(r.ok) resolve({message:200, data:{}});
                else     reject({message: r.error || "audioMonitorAnswer failed"});
            }).catch((e:any) => reject({message: e?.message || "audioMonitorAnswer error"}));
        }catch(e:any){ reject({message: e?.message || "audioMonitorAnswer error"}); }
    });
});

server.addRoute("POST", "audioMonitorIce","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve) => {
        try{
            let listenerId = (typeof postData?.listenerId === "string") ? postData.listenerId : "";
            let candidate  = postData?.candidate;
            if(listenerId && candidate){
                audioMonitor.ice(listenerId, candidate).catch(()=>{});
            }
            resolve({message:200, data:{}});
        }catch(e){ resolve({message:200, data:{}}); }
    });
});

server.addRoute("POST", "audioMonitorSetChannels","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let listenerId = (typeof postData?.listenerId === "string") ? postData.listenerId : "";
            let channels  = postData?.channels;
            if(!listenerId || !Array.isArray(channels) || channels.length !== 2){
                reject({message:"audioMonitorSetChannels: listenerId + channels[2] required"});
                return;
            }
            let ok = audioMonitor.setChannels(listenerId, [Number(channels[0])|0, Number(channels[1])|0]);
            if(ok) resolve({message:200, data:{}});
            else   reject({message:"no such listener / producer"});
        }catch(e:any){ reject({message: e?.message || "audioMonitorSetChannels error"}); }
    });
});

server.addRoute("POST", "audioMonitorUnsubscribe","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve) => {
        try{
            let listenerId = (typeof postData?.listenerId === "string") ? postData.listenerId : "";
            if(listenerId){
                audioMonitor.unsubscribe(listenerId).catch(()=>{});
            }
            resolve({message:200, data:{}});
        }catch(e){ resolve({message:200, data:{}}); }
    });
});


// SDP on demand for the Details page viewer / audio monitor. Raw SDPs are
// no longer part of the "nmos" sync object (they dominated its size); the
// server keeps them in its manifest cache and hands out single files here.
server.addRoute("POST", "getSenderSdp","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let id = (typeof postData?.id === "string") ? postData.id : "";
            let nmosId = id.startsWith("nmos_") ? id.substring(5) : id;
            if(!nmosId){ reject({message:"getSenderSdp: id required"}); return; }
            let raw = crosspoint?.nmosState?.sendersManifestDetail?.[nmosId]?._RAWSDP;
            if(typeof raw === "string" && raw.length > 0){
                resolve({message:200, data:{ sdp: raw }});
            }else{
                reject({message:"No SDP cached for this sender."});
            }
        }catch(e:any){ reject({message: e?.message || "getSenderSdp failed"}); }
    });
});

// BCP-008: live packet counters (lost/late resp. transmission errors) for
// the status modal — fetched from the device on demand.
server.addRoute("POST", "bcp008Counters","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let id = (typeof postData?.id === "string") ? postData.id : "";
            let nmosId = id.startsWith("nmos_") ? id.substring(5) : id;
            if(!nmosId){ reject({message:"bcp008Counters: id required"}); return; }
            if(!Bcp008Monitor.instance){ reject({message:"BCP-008 monitoring not running."}); return; }
            Bcp008Monitor.instance.getPacketCounters(nmosId).then((groups:any) => {
                if(groups) resolve({message:200, data:{ groups }});
                else       reject({message:"No BCP-008 monitor connected for this flow."});
            }).catch((e:any) => reject({message: e?.message || "bcp008Counters failed"}));
        }catch(e:any){ reject({message: e?.message || "bcp008Counters failed"}); }
    });
});

// BCP-008: reset the status transition counters + messages of the
// NcStatusMonitor watching this sender/receiver (IS-12 method 4m3).
server.addRoute("POST", "bcp008Reset","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let id = (typeof postData?.id === "string") ? postData.id : "";
            let nmosId = id.startsWith("nmos_") ? id.substring(5) : id;
            if(!nmosId){ reject({message:"bcp008Reset: id required"}); return; }
            if(!Bcp008Monitor.instance){ reject({message:"BCP-008 monitoring not running."}); return; }
            Bcp008Monitor.instance.resetCounters(nmosId).then((ok:boolean) => {
                if(ok) resolve({message:200, data:{}});
                else   reject({message:"No BCP-008 monitor connected for this flow."});
            }).catch((e:any) => reject({message: e?.message || "bcp008Reset failed"}));
        }catch(e:any){ reject({message: e?.message || "bcp008Reset failed"}); }
    });
});


// BCP-008: reset the counters of EVERY monitored sender, receiver or both.
// The per-flow button lives in the status modal; this is the crosspoint-wide
// one. Write permission, like every other action route.
server.addRoute("POST", "bcp008ResetAll","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        try{
            let kind = (postData?.kind === "sender" || postData?.kind === "receiver") ? postData.kind : "all";
            if(!Bcp008Monitor.instance){ reject({message:"BCP-008 monitoring not running."}); return; }
            Bcp008Monitor.instance.resetAll(kind).then((r:any) => {
                resolve({message:200, data:{ ok: r.ok, failed: r.failed }});
            }).catch((e:any) => reject({message: e?.message || "bcp008ResetAll failed"}));
        }catch(e:any){ reject({message: e?.message || "bcp008ResetAll failed"}); }
    });
});


server.addRoute("POST", "togglehidden","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .toggleHidden(postData.id)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});



// Crosspoint editor
server.addRoute("POST", "crosspoint","global", (client: WebsocketClient, query:string[], postData: any) => {
    return new Promise((resolve, reject) => {
        crosspoint
            .crosspointApi(postData)
            .then((m) => resolve(m))
            .catch((m) => reject(m));
    });
});


