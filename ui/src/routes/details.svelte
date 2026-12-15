<script lang="ts">
    import ServerConnector from "../lib/ServerConnector/ServerConnectorService"
    import type { Subject } from "rxjs";
    import { onDestroy, onMount } from "svelte";

    import { Icon, MagnifyingGlass, Pencil, ChevronRight,
       VideoCamera, Microphone, DocumentText,
       CodeBracketSquare, ArrowTopRightOnSquare,
       ChevronDoubleDown, ChevronDoubleUp, ArrowsRightLeft, Eye, EyeSlash, Tag, CheckCircle
     } from "svelte-hero-icons";
    import GatewayDeviceDialog from "../lib/GatewayDeviceDialog.svelte";
    import { senderNames } from "../lib/gateway";
    import type { Gateway } from "../lib/gateway";

    import ScrollArea from "../lib/ScrollArea.svelte";
    import { getSearchTokens, tokenSearch } from "../lib/functions";
    import OverlayMenuService from "../lib/OverlayMenu/OverlayMenuService";
    import { bitrateTip } from "../lib/bitrate";
    import EventValue from "../lib/EventValue.svelte";
    import AudioMonitorPlayer from "../lib/AudioMonitor/AudioMonitorPlayer.svelte";
    import { senderSdp } from "../lib/AudioMonitor/senderSdp";
    import Headphones from "../lib/AudioMonitor/Headphones.svelte";
    import RenameDialog from "../lib/RenameDialog.svelte";
    import { switchFlow } from "../lib/activation";
    import { legacyCopy, downloadText, fileSafe } from "../lib/clipboard";
    import ChannelMapDialog from "../lib/ChannelMapDialog.svelte";


    // IS-07 (Event & Tally) travels over WebSocket or MQTT: no transport file.
    function isEventTransport(transport:string):boolean{
      return transport === "websocket" || transport === "mqtt";
    }
    // What the type glyph's tooltip calls a flow: a data flow is ANC
    // (ST 2110-40) on RTP, events (IS-07) on WebSocket or MQTT.
    function typeName(type:string, transport:string):string{
      if(type === "data") return isEventTransport(transport) ? "Events" : "ANC";
      return type.toUpperCase();
    }

    // Same icon set as Crosspoint sender side
    function getFlowTypeIcon(type:string){
      switch(type){
        case "video":
          return VideoCamera;
        case "audio":
        case "audiochannel":
          return Microphone;
        case "data":
        case "mqtt":
        case "websocket":
          return CodeBracketSquare;
        default:
          return CodeBracketSquare;
      }
    }


    // ----- Filter state (persisted to localStorage) -----
    let filter:any = {
      version:"21005",
      expanded: { devices:[] },
      // Per-device collapse state for sub-sections. Default is "expanded";
      // a device id in these lists means the section is COLLAPSED.
      collapsedSenders: [],
      collapsedReceivers: [],
      // Node groups folded down to their single header line (keyed by
      // nodeId). Guarded after the localStorage load because older saved
      // filters of the same version don't have the field yet.
      collapsedNodes: [],
      // One search over names, description, tags, maker, format / codec and
      // addresses (up to 4.98 three fields: names, codec / format, IP).
      search:"",
      // "" = devices under their NMOS node; a tag key ("user:Raum",
      // "asset:manufacturer") = devices grouped by that tag's value.
      groupBy:""
    };

    // ----- Source data -----
    // The crosspoint sync carries everything we need — devices, senders,
    // receivers, plus the server-side enrichment (legs, codecs, node label,
    // gmid, device URL, connected-sender label). Raw SDPs are fetched on
    // demand via the getSenderSdp route — the multi-MB nmos sync object is
    // no longer subscribed here.
    let sourceState:any = { devices: [] };

    let sync:Subject<any>;
    // IS-07 values per flow id (server: publishEventState), empty while the
    // Event & Tally monitor is off.
    let syncEvents:Subject<any>;

    // ----- Gateways (5.11): senders picked here become a device in another registry -----
    let syncGateways:Subject<any>;
    let gateways:Gateway[] = [];
    let gatewayDeviceDialog:GatewayDeviceDialog;
    let selecting = false;
    let selected:Set<string> = new Set();     // NMOS ids of the ticked senders
    let pickOpen = false;
    $: gwNames = senderNames(sourceState);
    function toggleSelecting(){
      selecting = !selecting;
      selected = new Set();
      pickOpen = false;
    }
    function toggleSel(id:string){
      const next = new Set(selected);
      if(next.has(id)) next.delete(id); else next.add(id);
      selected = next;
    }
    function endSelecting(){ selecting = false; selected = new Set(); pickOpen = false; }
    function newGatewayDevice(){
      const picked = Array.from(selected);
      endSelecting();
      gatewayDeviceDialog.open(null, gateways[0]?.id || "", picked);
    }
    function addToGatewayDevice(g:Gateway, d:any){
      const picked = Array.from(selected);
      endSelecting();
      gatewayDeviceDialog.open(d, g.id, picked);
    }
    let eventFlows:any = {};
    let syncSetup:Subject<any>;


    // ----- Build & render flat device list -----
    interface SenderRow {
      id:string;
      nmosId:string;
      type:string;
      name:string;
      alias:string;
      active:boolean;
      available:boolean;
      manifestOk:boolean;
      hidden:boolean;      // left out of the Crosspoint matrix
      format:string;
      codec:string;
      bitrate:any;
      legs: Array<{ index:number, dstIp:string, dstPort:string|number, srcIp:string, dup?:boolean, dupText?:string }>;
      // Raw SDP carried directly on the flow for virtual senders (no NMOS
      // manifest fetch available). Empty string for normal NMOS senders.
      sdp:string;
      // True when this sender lives on our own virtual NMOS device. The
      // multicast / port edit pencil is suppressed because PATCH /staged
      // returns 405 for virtual senders (their address comes from the
      // pasted SDP, not from IS-05).
      isVirtual:boolean;
      // Transport family ("rtp", "mxl", ...), "" when unknown. Only an RTP
      // sender has a destination address, so only it gets the edit pencil.
      transport:string;
      // BCP-007-03 MXL sender: domain + flow id instead of legs.
      // IS-07: "WS"/"MQTT" and the server or broker, null otherwise.
      is07:{ tag:string, host:string, tip:string } | null;
      mxl:{ domainId:string, flowId:string } | null;
      // IS-08: where its channels come from, in runs (server-computed).
      channelSources:any[];
      // IS-13 description and tags (server: annotationNotes.ts), or null.
      notes:any;
    }
    interface ReceiverRow {
      id:string;
      nmosId:string;
      type:string;
      name:string;
      alias:string;
      active:boolean;
      available:boolean;
      hidden:boolean;      // left out of the Crosspoint matrix
      codec:string;
      // Info copied from the currently connected sender (if any)
      connectedSenderId:string;
      connectedSenderLabel:string;
      format:string;
      bitrate:any;
      legs: Array<{ index:number, dstIp:string, dstPort:string|number, srcIp:string, dup?:boolean, dupText?:string }>;
      // MXL receiver: what it reads (copied from the connected sender), or
      // isMxl with null when nothing is connected yet.
      is07:{ tag:string, host:string, tip:string } | null;
      isMxl:boolean;
      // Transport family ("rtp", "mxl", "websocket", "mqtt"), "" when unknown.
      transport:string;
      mxl:{ domainId:string, flowId:string } | null;
      // IS-08: which output channels its channels feed (server-computed).
      channelTargets:any[];
      // IS-13 description and tags (server: annotationNotes.ts), or null.
      notes:any;
    }
    interface DeviceRow {
      id:string;
      // Display label, format: "Node - Device"
      label:string;
      // Device-only label (no node prefix) — used inside a node group where
      // the node name already sits in the group header. Backend-computed.
      shortLabel:string;
      // NMOS Node backing this device (backend-resolved, offline-cached).
      nodeId:string;
      nodeLabel:string;
      // Raw registry node label + operator node alias (for the rename modal).
      nodeLabelRaw:string;
      nodeAlias:string;
      // IS-13: the node behind this device offers the Annotation API.
      annotatable:boolean;
      // Tooltip with original NMOS labels
      tooltip:string;
      // The crosspoint device's alias (used for the change-alias modal)
      alias:string;
      name:string;
      // Sorting number; the matrix lists devices by it. -1 when none.
      num:number;
      available:boolean;
      hidden:boolean;      // the whole device is left out of the Crosspoint matrix
      asset:any;           // manufacturer and product name (server: assetInfo.ts): { text, tooltip }
      nodeAsset:any;       // the same of its node
      notes:any;           // IS-13 description and tags (server: annotationNotes.ts), or null
      nodeNotes:any;       // the same of its node
      groupTags:any[];     // tags to group by, {key, label, value} (server: annotationNotes.groupTags)
      nodeHidden:boolean;  // ... or its whole node is
      // PTP Grand-Master ID the node clock is locked to (or "" if none / not PTP).
      gmid:string;
      // Whether that clock currently reports "locked:true"
      gmidLocked:boolean;
      // Link to the device's web UI (derived from the NMOS Node's href). "" if unknown.
      deviceUrl:string;
      // True for our own virtual NMOS devices (settings.virtualDevices).
      // Used by the template to skip controls that don't make sense here
      // (Forget would just trigger an immediate re-register; multicast
      // editing is rejected with 405).
      isVirtual:boolean;
      // IS-08 Channel Map, names resolved by the server; null without one.
      channelMap:any;
      // Total bandwidth it sends / receives (server-computed), or null.
      bandwidth:any;
      senders:SenderRow[];
      receivers:ReceiverRow[];
    }

    let deviceList:DeviceRow[] = [];
    // Devices sharing an NMOS node are rendered under one node header —
    // but only when the node actually has MORE than one device; a
    // single-device node renders as a plain card exactly as before.
    interface NodeGroup {
      key:string;          // nodeId (or dev.id for standalone devices)
      label:string;        // node label shown in the group header
      grouped:boolean;     // true = render header + nested cards
      tag:boolean;         // a group of one tag value, not a node (filter.groupBy)
      tx:number;           // aggregate sender count (header badge)
      rx:number;           // aggregate receiver count
      bandwidth:any;       // the node's total bandwidth (server-computed)
      devices:DeviceRow[];
    }
    let nodeGroups:NodeGroup[] = [];
    // Duplicate-multicast detection lives in the backend now: the server
    // marks conflicting legs (leg.dup + leg.dupText with the other owners)
    // and publishes crosspointState.activeLegIps for the live-edit check.
    // (Per-page counter removed — moved to the global widget at the top of
    // the right-hand nav so the Dev/TX/RX numbers are visible everywhere.)

    // Acceptable PTP GMID — comes from the Setup page via the `setupConfig` sync.
    // Used to colour the device status dot green (match) vs. yellow (mismatch).
    let acceptableGmid:string = "";

    // Normalise GMIDs so different separator / case styles compare cleanly.
    function normaliseGmid(v:string){
      if(!v){return "";}
      return v.toUpperCase().replace(/[^0-9A-F]/g,"");
    }

    function deviceDotClass(dev:DeviceRow){
      if(!dev.available){ return "error"; }
      let want = normaliseGmid(acceptableGmid);
      // If no acceptable GMID is configured, stay on the previous behaviour (green).
      if(!want){ return "success"; }
      let have = normaliseGmid(dev.gmid);
      if(have && have === want && dev.gmidLocked){
        return "success";
      }
      // PTP not locked or wrong GM → yellow / warning
      return "warning";
    }


    function renderBitrate(bitrate:any){
      // bitrate may be number (legacy) or { v:number, hint:string }
      let v:number = 0;
      let hint:string = "ok";
      if(typeof bitrate === "number"){
        v = bitrate;
      }else if(bitrate && typeof bitrate === "object"){
        v = Number(bitrate.v) || 0;
        hint = bitrate.hint || "ok";
      }
      // One decimal place
      v = Math.round(v*10)/10;
      if(hint === "unknown" || v <= 0){
        return "—";
      }
      if(v < 1){
        return "< 1 Mbit/s";
      }
      // toFixed(1) so 1000 prints as "1000.0" — keeps the column visually consistent.
      // No "ca." / "max " prefix anymore — the hint is available via tooltip if needed.
      return v.toFixed(1) + " Mbit/s";
    }

    // A flow matches when every &&-part of one ||-alternative is found in
    // one of its fields or those of its device and node.
    function matchesSearch(row:any, deviceFields:any, tokens:string[][]){
      const ip = row.legs.map((l:any)=>l.dstIp+" "+l.srcIp).join(" ") + (row.mxl ? " " + row.mxl.flowId + " " + row.mxl.domainId : "") + (row.is07 ? " " + row.is07.host : "");
      const fields:any = { ...deviceFields, alias: row.alias, name: row.name, notes: row.notes?.text || "", format: row.format, codec: row.codec, ip };
      return tokenSearch(fields, tokens, Object.keys(fields));
    }

    // The heads stay one line: description, counts, bandwidth and tags
    // show on hover of the name. Each piece is the server's
    // (annotationNotes.ts, bandwidth.ts); this only puts them in lines.
    function headTip(first:string, notes:any, tx:number, rx:number, bw:any, devices = -1, hint = ""){
      const rate = [bw?.tx?.label ? "↑ " + bw.tx.label : "", bw?.rx?.label ? "↓ " + bw.rx.label : ""].filter(x => x).join("  ");
      const counts = [devices >= 0 ? devices + (devices === 1 ? " device" : " devices") : "", tx + " TX", rx + " RX", rate].filter(x => x).join(" · ");
      return [first, notes?.shown || "", counts, notes?.tagText || "", hint].filter(x => x).join("\n");
    }

    function rebuild(){
      let newList:DeviceRow[] = [];

      let cpDevices:any[] = (sourceState && Array.isArray(sourceState.devices)) ? sourceState.devices : [];

      let searchTokens = filter.search ? getSearchTokens(filter.search) : [];

      cpDevices.forEach((dev:any)=>{
        let flowTypeList = ["video","audio","data","audiochannel","mqtt","websocket","unknown"];
        let allSenders:any[] = [];
        flowTypeList.forEach((t)=>{
          if(dev.senders && Array.isArray(dev.senders[t])){
            allSenders = allSenders.concat(dev.senders[t]);
          }
        });
        let allReceivers:any[] = [];
        flowTypeList.forEach((t)=>{
          if(dev.receivers && Array.isArray(dev.receivers[t])){
            allReceivers = allReceivers.concat(dev.receivers[t]);
          }
        });
        if(allSenders.length === 0 && allReceivers.length === 0){
          return;
        }

        // Server-side enrichment (CrosspointAbstraction.enrichCrosspointState)
        // already attaches the final display name + tooltip (displayLabel /
        // displayTooltip), plus nodeLabel / gmid / deviceUrl per device and
        // legs / codec / connectedSenderLabel per flow. No label logic or raw
        // NMOS parsing happens in the UI any more. nodeLabel is still read
        // for the token-search (operators search by node name too).
        let nodeLabel:string = dev.nodeLabel || "";
        let deviceAlias = dev.alias || dev.name || "";
        let combinedLabel = dev.displayLabel || deviceAlias;
        let tooltipStr = dev.displayTooltip || combinedLabel;
        // What the search finds a flow by besides its own fields: its
        // device and node — names, description and tags, maker and product.
        const deviceFields:any = {
          deviceAlias, deviceName: dev.name || "", deviceNotes: dev.notes?.text || "",
          deviceAsset: dev.asset?.text || "", deviceTags: (Array.isArray(dev.groupTags) ? dev.groupTags : []).map((t:any) => t?.value || "").join(" "),
          nodeLabel, nodeNotes: dev.nodeNotes?.text || "", nodeAsset: dev.nodeAsset?.text || ""
        };


        // Build sender rows
        let senderRows:SenderRow[] = [];
        allSenders.forEach((s:any)=>{
          let legs:Array<{ index:number, dstIp:string, dstPort:string|number, srcIp:string, dup?:boolean, dupText?:string }> = Array.isArray(s.legs) ? s.legs : [];

          let row:SenderRow = {
            id: s.id,
            nmosId: (typeof s.id === "string" && s.id.startsWith("nmos_")) ? s.id.substring(5) : "",
            type: s.type,
            name: s.name,
            alias: s.alias || s.name,
            active: !!s.active,
            available: !!s.available,
            manifestOk: !!s.manifestOk,
            hidden: !!s.hidden,
            format: s.format || "",
            codec: s.codec || "",
            bitrate: s.bitrate,
            legs,
            sdp: (typeof s.sdp === "string") ? s.sdp : "",
            isVirtual: !!s.isVirtual,
            transport: s.capabilities?.transport || "",
            mxl: s.capabilities?.transport === "mxl" ? (s.mxl || { domainId:"", flowId:"" }) : null,
            is07: s.is07 || null,
            channelSources: Array.isArray(s.channelSources) ? s.channelSources : [],
            notes: s.notes || null
          };

          if(searchTokens.length > 0 && !matchesSearch(row, deviceFields, searchTokens)){
            return;
          }
          senderRows.push(row);
        });

        // The server sends them in order: by type, then the name shown, the
        // same order the crosspoint matrix uses (deviceOrder.sortDeviceFlows).


        // ----- Receivers for this device -----
        let receiverRows:ReceiverRow[] = [];
        allReceivers.forEach((r:any)=>{
          let row:ReceiverRow = {
            id: r.id,
            nmosId: (typeof r.id === "string" && r.id.startsWith("nmos_")) ? r.id.substring(5) : "",
            type: r.type,
            name: r.name,
            alias: r.alias || r.name,
            active: !!r.active,
            available: !!r.available,
            hidden: !!r.hidden,
            codec: r.codec || "",
            connectedSenderId: r.connectedSenderId || "",
            connectedSenderLabel: r.connectedSenderLabel || "",
            format: r.format || "",
            bitrate: r.bitrate,
            legs: Array.isArray(r.legs) ? r.legs : [],
            transport: r.capabilities?.transport || "",
            isMxl: r.capabilities?.transport === "mxl",
            is07: r.is07 || null,
            mxl: r.mxl || null,
            channelTargets: Array.isArray(r.channelTargets) ? r.channelTargets : [],
            notes: r.notes || null
          };

          if(searchTokens.length > 0 && !matchesSearch(row, deviceFields, searchTokens)){
            return;
          }
          receiverRows.push(row);
        });


        if(senderRows.length === 0 && receiverRows.length === 0){
          return;
        }

        newList.push({
          id: dev.id,
          label: combinedLabel,
          shortLabel: dev.displayLabelShort || combinedLabel,
          nodeId: dev.nodeId || "",
          nodeLabel: nodeLabel,
          nodeLabelRaw: dev.nodeLabelRaw || nodeLabel,
          nodeAlias: dev.nodeAlias || "",
          annotatable: !!dev.annotatable,
          tooltip: tooltipStr,
          alias: deviceAlias,
          name: dev.name || "",
          num: (typeof dev.num === "number") ? dev.num : -1,
          available: !!dev.available,
          hidden: !!dev.hidden,
          nodeHidden: !!dev.nodeHidden,
          asset: dev.asset || null,
          nodeAsset: dev.nodeAsset || null,
          notes: dev.notes || null,
          nodeNotes: dev.nodeNotes || null,
          groupTags: Array.isArray(dev.groupTags) ? dev.groupTags : [],
          gmid: dev.gmid || "",
          gmidLocked: !!dev.gmidLocked,
          deviceUrl: dev.deviceUrl || "",
          isVirtual: !!dev.isVirtual,
          channelMap: dev.channelMap || null,
          bandwidth: dev.bandwidth || null,
          senders: senderRows,
          receivers: receiverRows
        });
      });

      // No sort here: the server sends devices in sorting number order
      // (deviceOrder.ts), the order of the matrix.

      // Group devices by their NMOS node. Groups keep the position of their
      // first device, so a node sits at its lowest number; only nodes with
      // 2+ devices get the header treatment, single-device nodes render as
      // plain cards.
      let groupByKey:{[key:string]:NodeGroup} = {};
      let newGroups:NodeGroup[] = [];
      newList.forEach((row)=>{
        let key = row.nodeId || row.id;
        let grp = groupByKey[key];
        if(!grp){
          grp = { key, label: row.nodeLabel || row.label, grouped:false, tag:false, tx:0, rx:0,
                  bandwidth: (row.nodeId && sourceState?.nodeBandwidth?.[row.nodeId]) || null, devices: [] };
          groupByKey[key] = grp;
          newGroups.push(grp);
        }
        if(row.nodeLabel){ grp.label = row.nodeLabel; }
        grp.devices.push(row);
        grp.tx += row.senders.length;
        grp.rx += row.receivers.length;
      });
      newGroups.forEach((g)=>{ g.grouped = g.devices.length > 1; });

      // Reassign — this is what makes Svelte re-render
      deviceList = newList;
      nodeGroups = tagName(filter.groupBy) ? tagGroups(newList, filter.groupBy) : newGroups;
      computeOfflineDevices();
    }


    // Grouping by a tag: one group per value, in natural order, devices in
    // their sorting-number order within; those without the tag come last.
    // A tag that no device carries any more falls back to node grouping.
    function tagName(key:string):string{
      if(!key) return "";
      const t = (sourceState?.groupTagNames || []).find((x:any) => x && x.key === key);
      return t ? t.label : "";
    }
    function tagGroups(list:DeviceRow[], key:string):NodeGroup[]{
      const name = tagName(key);
      const byValue:{[v:string]:NodeGroup} = {};
      for(const row of list){
        const value = (row.groupTags.find((t:any) => t && t.key === key) || { value: "" }).value;
        const k = "tag:" + key + "=" + value;
        const grp = byValue[value] ||= { key: k, label: value ? value : "Without " + name, grouped: true, tag: true,
                                         tx: 0, rx: 0, bandwidth: null, devices: [] };
        grp.devices.push(row);
        grp.tx += row.senders.length;
        grp.rx += row.receivers.length;
      }
      const values = Object.keys(byValue).sort((a, b) => a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
      return values.map((v) => byValue[v]);
    }
    function changeGroupBy(){
      filter = filter;
      saveFilter();
      scheduleRebuild();
    }

    function saveFilter(){
      try{
        localStorage.setItem("nmos_details_filter", JSON.stringify(filter));
      }catch(e){}
    }

    let filterTimeout:any = null;
    function changeFilter(immediate=false){
      if(immediate){
        if(filterTimeout){clearTimeout(filterTimeout);filterTimeout=null;}
        rebuild();
        saveFilter();
        return;
      }
      if(filterTimeout){clearTimeout(filterTimeout);}
      filterTimeout = setTimeout(()=>{
        rebuild();
        saveFilter();
      },200);
    }


    // ----- Coalesce rapid sync patches into one rebuild per animation frame -----
    // The crosspoint and nmos SyncObjects each push a JSON-patch on every
    // upstream change. When the registry has lots of senders these arrive in
    // bursts (one per IS-04 event). rebuild() does a full O(devices*flows)
    // walk plus DOM regeneration, so running it once per patch is the
    // dominant cost on slow machines. requestAnimationFrame coalesces every
    // patch that lands inside the same frame into a single rebuild() — the
    // user never sees intermediate states anyway. Falls back to setTimeout
    // when rAF isn't available (e.g. SSR-style environments).
    let rebuildScheduled = false;
    function scheduleRebuild(){
      if(rebuildScheduled) return;
      rebuildScheduled = true;
      const run = () => {
        rebuildScheduled = false;
        try{ rebuild(); }catch(e){}
      };
      if(typeof requestAnimationFrame === "function"){
        requestAnimationFrame(run);
      }else{
        setTimeout(run, 16);
      }
    }


    onMount(async () => {
      try{
        let f = localStorage.getItem("nmos_details_filter");
        if(f){
          let tempFilter = JSON.parse(f);
          if(tempFilter.version == filter.version){
            filter = tempFilter;
            // Same-version filters saved before the node-collapse feature
            // lack this field — backfill instead of bumping the version
            // (which would wipe the user's expand state).
            if(!Array.isArray(filter.collapsedNodes)){ filter.collapsedNodes = []; }
            if(typeof filter.groupBy !== "string"){ filter.groupBy = ""; }
            // The codec / format and IP fields are gone; a term left in
            // them would filter without being seen.
            if("searchFormat" in filter || "searchIp" in filter){
              delete filter.searchFormat;
              delete filter.searchIp;
              saveFilter();
            }
          }else{
            saveFilter();
          }
        }
      }catch(e){}

      sync = ServerConnector.sync("crosspoint")
      sync.subscribe((obj:any)=>{
        sourceState = obj;
        scheduleRebuild();
      });
      syncGateways = ServerConnector.sync("gateways");
      syncGateways.subscribe((obj:any)=>{
        if(obj && Array.isArray(obj.gateways)){ gateways = obj.gateways; }
      });
      syncEvents = ServerConnector.sync("eventState")
      syncEvents.subscribe((obj:any)=>{
        eventFlows = (obj && obj.flows) ? obj.flows : {};
      });
      syncSetup = ServerConnector.sync("setupConfig")
      syncSetup.subscribe((obj:any)=>{
        if(obj && typeof obj.acceptableGmid === "string"){
          acceptableGmid = obj.acceptableGmid;
          // Re-render so device dots reflect the new threshold without
          // waiting for the next crosspoint patch.
          deviceList = deviceList;
          nodeGroups = nodeGroups;
        }
        if(obj && obj.audioMonitor && typeof obj.audioMonitor.enabled === "boolean"){
          audioMonitorEnabled = obj.audioMonitor.enabled;
          // If the feature was just turned off and a player is still
          // open, close it — its WebRTC session is already torn down
          // server-side.
          if(!audioMonitorEnabled){
            monitorActiveId = "";
            monitorActiveSdp = "";
          }
        }
      });
    });

    onDestroy(() => {
      try{sync && sync.unsubscribe();}catch(e){}
      try{ServerConnector.unsync("crosspoint");}catch(e){}
      try{syncSetup && syncSetup.unsubscribe();}catch(e){}
      try{syncEvents && syncEvents.unsubscribe();}catch(e){}
      try{ServerConnector.unsync("eventState");}catch(e){}
      try{syncGateways && syncGateways.unsubscribe();}catch(e){}
      try{ServerConnector.unsync("gateways");}catch(e){}
      try{ServerConnector.unsync("setupConfig");}catch(e){}
    });


    // ----- Expand / collapse: use array reassignment so Svelte detects the change -----
    function toggleDevice(id:string){
      let list = filter.expanded.devices || [];
      if(list.includes(id)){
        filter.expanded.devices = list.filter((d:string) => d !== id);
      }else{
        filter.expanded.devices = [...list, id];
      }
      // Reassign filter itself too, to be safe with nested-object reactivity
      filter = filter;
      saveFilter();
    }

    // ----- IS-08 Channel Map -----
    // The server sends it complete (names resolved, runs and ranges worked
    // out). Here only: which maps are open, short tags and colours for the
    // inputs, and the text the rows show.
    // IS-08: the Channel Map opens as a window (ChannelMapDialog).
    let cmDialog:ChannelMapDialog;
    function cmRange(a:number, b:number){ return a === b ? "" + a : a + "–" + b; }
    function cmSourcesText(segs:any[]){
      return segs.map((s:any) => s.input === null ? "muted " + cmRange(s.outFrom, s.outTo) : s.name + " " + cmRange(s.from, s.to)).join(" · ");
    }
    function cmSourcesTip(segs:any[]){
      return segs.map((s:any) => "Channel " + cmRange(s.outFrom, s.outTo) + (s.input === null ? ": muted" : " ← " + s.name + " " + cmRange(s.from, s.to))).join("\n");
    }
    function cmTargetsText(ts:any[]){
      return ts.map((t:any) => t.name + " " + t.ranges.map((r:any) => cmRange(r[0], r[1])).join(", ")).join(" · ");
    }

    // Expand / collapse every device at once (button next to the filters).
    // "Expand all" also unfolds collapsed node groups; "Collapse all" folds
    // every group down to its header line.
    $: allExpanded = deviceList.length > 0
      && deviceList.every(d => filter.expanded.devices.includes(d.id))
      && (filter.collapsedNodes || []).length === 0;
    function toggleExpandAll(){
      if(allExpanded){
        filter.expanded.devices = [];
        filter.collapsedNodes = nodeGroups.filter(g => g.grouped).map(g => g.key);
      }else{
        filter.expanded.devices = deviceList.map(d => d.id);
        filter.collapsedNodes = [];
      }
      filter = filter;
      saveFilter();
    }

    // Status dot for the node header: red when the whole node is gone,
    // otherwise the PTP-aware state of a representative online device
    // (GMID / lock are node-level properties anyway).
    function nodeGroupDotClass(grp:NodeGroup){
      if(grp.devices.every(d => !d.available)){ return "error"; }
      return deviceDotClass(nodeRep(grp));
    }
    function nodeRep(grp:NodeGroup):DeviceRow{
      return grp.devices.find(d => d.available) || grp.devices[0];
    }

    // The status dot is availability and PTP in one: red offline, yellow
    // online but not locked to the accepted Grand-Master, green online and
    // locked to it, or online when none is set. The tooltip says which.
    function dotTip(dev:DeviceRow, cls:string){
      if(cls === "error"){ return "Offline"; }
      const want = normaliseGmid(acceptableGmid);
      let ptp = !dev.gmid ? "no PTP clock" :
                !dev.gmidLocked ? "PTP not locked (Grand-Master " + dev.gmid + ")" :
                want && normaliseGmid(dev.gmid) === want ? "PTP locked to the accepted Grand-Master " + dev.gmid :
                "PTP locked to " + dev.gmid;
      return "Online · " + ptp + (want && cls !== "success" ? "; the accepted Grand-Master is " + acceptableGmid : "");
    }

    // The node's sorting number: the lowest of its devices (server:
    // crosspointState.nodeNum). Setting it gives its devices that number and
    // the following ones, in their order; devices in the way move back.
    // Empty clears their numbers.
    function nodeNumOf(grp:NodeGroup):number{
      const n = sourceState?.nodeNum?.[grp.key];
      return typeof n === "number" && n > 0 ? n : -1;
    }
    function changeNodeNum(grp:NodeGroup, e:Event){
      let input = e.currentTarget as HTMLInputElement;
      let v = input.value.trim();
      let num = v === "" ? -1 : (/^\d+$/.test(v) ? Number(v) : 0);
      const back = () => { const n = nodeNumOf(grp); input.value = n > 0 ? ("" + n) : ""; };
      if(!(num === -1 || (num > 0 && Number.isSafeInteger(num)))){ back(); return; }
      ServerConnector.post("crosspoint", { action:"numbernode", nodeId: grp.key, num }).catch(back);
    }

    // Node-group header click: fold the whole group down to its single
    // header line (device cards hidden entirely) — or bring it back.
    function toggleNodeGroup(grp:NodeGroup){
      let list = filter.collapsedNodes || [];
      if(list.includes(grp.key)){
        filter.collapsedNodes = list.filter((k:string) => k !== grp.key);
      }else{
        filter.collapsedNodes = [...list, grp.key];
      }
      filter = filter;
      saveFilter();
    }

    // Merged media description for the combined column:
    // "24 Bit LPCM · 48kHz·2ch" — codec and format joined, empty parts dropped.
    function mediaText(row:{codec:string, format:string}){
      let parts:string[] = [];
      if(row.codec)  parts.push(row.codec);
      if(row.format) parts.push(row.format);
      return parts.join(" · ");
    }


    // ----- Toggle sender activation (same as Crosspoint page) -----
    // Off in Setup: the glyph only shows the state.
    $: senderActivation = !sourceState || sourceState.senderActivation !== false;
    function toggleSenderActive(flow:SenderRow){
      if(!senderActivation) return;
      switchFlow("sender", flow);
    }

    // ----- Toggle receiver activation -----
    // For receivers we only toggle master_enable. If the receiver still has a
    // sender_id staged from a previous connection, re-enabling will resume
    // reception. Disabling stops the stream but keeps the subscription.
    function toggleReceiverActive(recv:ReceiverRow){
      switchFlow("receiver", recv);
    }


    // ----- Edit dst-IP / dst-Port (send to sender) -----
    // Edit is explicit: the pencil opens ALL legs of that sender at once and
    // Save writes them in ONE IS-05 PATCH. On a 2022-7 sender editing leg by
    // leg meant two PATCHes and two activations — the stream dropped twice,
    // and a device that reconfigures both legs together saw a moment with one
    // new and one old address.
    let editingFlow:string = "";           // flow id ("" = nothing in edit)
    let legEditIps:string[] = [];          // by leg index
    let legEditPorts:string[] = [];
    let legEditOrig:Array<{ip:string, port:string}> = [];
    let legEditError:string = "";

    function legKey(flowId:string, legIndex:number){
      return flowId + ":" + legIndex;
    }
    function startLegEdit(flow:any, legIndex:number){
      editingFlow = flow.id;
      legEditIps = [];
      legEditPorts = [];
      legEditOrig = [];
      (flow.legs || []).forEach((l:any)=>{
        let ip = l.dstIp || "";
        let port = (l.dstPort === undefined || l.dstPort === null) ? "" : (""+l.dstPort);
        legEditIps[l.index] = ip;
        legEditPorts[l.index] = port;
        legEditOrig[l.index] = { ip, port };
      });
      legEditError = "";
      // Focus the IP input of the leg whose pencil was clicked
      setTimeout(()=>{
        try{
          let el = document.querySelector(".det-leg-input-ip-"+legKey(flow.id, legIndex).replace(/[:]/g,"_")) as HTMLInputElement;
          if(el){ el.focus(); el.select(); }
        }catch(e){}
      }, 30);
    }
    function cancelLegEdit(){
      editingFlow = "";
      legEditIps = [];
      legEditPorts = [];
      legEditOrig = [];
      legEditError = "";
    }
    function commitLegEdit(flow:any){
      let legs:any[] = [];
      for(let l of (flow.legs || [])){
        let i = l.index;
        let ip = (legEditIps[i] || "").trim();
        let portStr = (legEditPorts[i] === undefined || legEditPorts[i] === null) ? "" : (""+legEditPorts[i]).trim();
        let orig = legEditOrig[i] || {ip:"", port:""};
        // Untouched legs stay out of the payload: sending their address back
        // would turn a pool-allocated leg into a manual override. The server
        // fills them from the sender's IS-05 active values anyway.
        if(ip === orig.ip && portStr === orig.port){ continue; }
        let p:number|null = null;
        if(portStr !== ""){
          let parsed = parseInt(portStr);
          if(isNaN(parsed) || parsed <= 0 || parsed > 65535){
            legEditError = "Leg " + (i+1) + ": Invalid Port (1-65535)";
            return;
          }
          p = parsed;
        }
        // Always include the multicast field so the server can distinguish
        // "user cleared the IP, please reset to the reserved lease address"
        // (multicast === "") from "user only changed the port" (multicast field
        // missing — not used here, kept for future protocol compatibility).
        let payload:any = { index: i, multicast: ip };
        if(p !== null){ payload.port = p; }
        legs.push(payload);
      }
      if(legs.length === 0){ cancelLegEdit(); return; }
      ServerConnector.post("setMulticast", {
        id: flow.id,
        data: { legs }
      }).catch((e:any)=>{
        ServerConnector.addFeedback({ level: "error", message: (e && e.message) ? e.message : "The change was not accepted." });
      });
      cancelLegEdit();
    }
    function legEditKey(e:KeyboardEvent, flow:any){
      if(e.keyCode === 13){ commitLegEdit(flow); }
      if(e.keyCode === 27){ cancelLegEdit(); }
    }

    /**
     * Live check while the user is editing a leg's destination IP. Returns
     * the conflicting active sender (any device, same leg index) or null.
     * The currently edited sender itself is excluded.
     *
     * Looks the typed address up in crosspointState.activeLegIps — the same
     * server-built map behind the DUP badges, covering ALL active senders
     * (before the page's search filters), so a conflict is caught even when
     * the other sender is currently filtered out of view.
     */
    function findActiveLegConflict(currentFlowId:string, legIndex:number, ip:string){
      if(!ip || !ip.trim()){ return null; }
      let owners:Array<{id:string,label:string}> = sourceState?.activeLegIps?.[legIndex]?.[ip.trim()] || [];
      let other = owners.find(o => o.id !== currentFlowId);
      if(other){ return { alias: other.label }; }
      return null;
    }


    // ----- Forget device (only for offline devices) -----
    let forgetModal:any;
    let forgetDevice:DeviceRow | null = null;
    function openForgetDialog(dev:DeviceRow){
      forgetDevice = dev;
      if(forgetModal){ forgetModal.showModal(); }
    }
    function confirmForget(){
      if(!forgetDevice){ return; }
      let devId = forgetDevice.id;
      ServerConnector.post("crosspoint", { action:"delete", devId: devId, flowId:"" })
        .catch(()=>{});
      forgetDevice = null;
      if(forgetModal){ forgetModal.close(); }
    }
    function cancelForget(){
      forgetDevice = null;
      if(forgetModal){ forgetModal.close(); }
    }

    // ----- Forget ALL offline devices at once -----
    // Same delete action as the per-device Forget, looped over every
    // offline device that still carries flows (matches card visibility).
    // Reads the UNFILTERED state on purpose: "all offline" should not
    // silently shrink to whatever the current search happens to show.
    let forgetAllModal:any;
    // Recomputed inside rebuild() (see computeOfflineDevices) instead of a
    // `$:` on sourceState — the subscribe callback reassigns sourceState on
    // EVERY patch, so a burst of N patches used to trigger N full walks over
    // all devices × 7 flow types plus a re-render of the dialog list. Now it
    // rides the same per-frame coalescing as the rest of the page.
    let offlineDevices:any[] = [];
    // Senders/receivers the registry no longer has, on a device that IS still
    // online — a device that drops a single sender leaves it behind in the
    // shadow, and "Forget offline" used to walk whole devices only, so those
    // strays could only be cleared one Forget button at a time.
    let staleFlows:any[] = [];
    function computeOfflineDevices(){
      const types = ["video","audio","data","audiochannel","mqtt","websocket","unknown"];
      const devices = ((sourceState && Array.isArray(sourceState.devices)) ? sourceState.devices : []);
      offlineDevices = devices.filter((d:any)=>{
        if(d.available){ return false; }
        let flows = 0;
        types.forEach((t)=>{
          flows += ((d.senders && d.senders[t]) ? d.senders[t].length : 0) + ((d.receivers && d.receivers[t]) ? d.receivers[t].length : 0);
        });
        return flows > 0;
      });
      let stale:any[] = [];
      devices.forEach((d:any)=>{
        if(!d.available){ return; }        // covered by the device sweep above
        types.forEach((t)=>{
          ((d.senders && d.senders[t]) ? d.senders[t] : []).forEach((f:any)=>{
            if(!f.available){ stale.push({ devId:String(d.id), flowId:String(f.id), label:(d.displayLabel || d.name || "") + " · " + (f.alias || f.name || f.id) }); }
          });
          ((d.receivers && d.receivers[t]) ? d.receivers[t] : []).forEach((f:any)=>{
            if(!f.available){ stale.push({ devId:String(d.id), flowId:String(f.id), label:(d.displayLabel || d.name || "") + " · " + (f.alias || f.name || f.id) }); }
          });
        });
      });
      staleFlows = stale;
    }
    function openForgetAllDialog(){
      if(forgetAllModal){ forgetAllModal.showModal(); }
    }
    async function confirmForgetAll(){
      // Snapshot the IDs as plain strings BEFORE the first delete lands:
      // spreading offlineDevices only copies the array, its elements still
      // reference the live sync state, and the jsonpatch stream arriving
      // after each processed delete rewrites those objects' fields in place
      // (array diffs patch every shifted element). Iterating the objects
      // therefore sent the same — freshly shifted — device id over and over
      // while other devices never got a delete at all, which is why the
      // button had to be pressed several times.
      const ids = offlineDevices.map((d:any)=>String(d.id));
      const flows = staleFlows.map((f:any)=>({ devId:String(f.devId), flowId:String(f.flowId) }));
      if(forgetAllModal){ forgetAllModal.close(); }
      for(const id of ids){
        try{ await ServerConnector.post("crosspoint", { action:"delete", devId: id, flowId:"" }); }catch(e){}
      }
      for(const f of flows){
        try{ await ServerConnector.post("crosspoint", { action:"delete", devId: f.devId, flowId: f.flowId }); }catch(e){}
      }
    }

    // ----- Forget individual sender / receiver (only for unavailable flows) -----
    // Per user request the confirmation dialog is skipped — the Forget button
    // only ever appears for offline flows anyway (the rendered button is
    // gated behind `!flow.available` / `!recv.available`), so an extra click
    // to confirm "yes, remove this thing that's not there anymore" was
    // pure friction. The server still releases the multicast lease for
    // sender deletes (see crosspointAbstraction.crosspointApi).
    // `kind` is kept in the signature for log/future use even though we no
    // longer pop a kind-specific modal.
    function openForgetFlowDialog(devId:string, _kind:"sender"|"receiver", row:SenderRow | ReceiverRow){
      if(!devId || !row || !row.id){ return; }
      ServerConnector.post("crosspoint", { action:"delete", devId: devId, flowId: row.id })
        .catch(()=>{});
    }


    // ----- Alias / Setup modals -----
    // Rename (RenameDialog); senders and receivers also in their window on
    // the Crosspoint page.
    let renameDialog:RenameDialog;
    // Asked once when the dialog opens, straight from the crosspoint state
    // the server computed it in (devices and flows carry `annotatable`).
    function annotatableId(id:string):boolean{
      try{
        if(id.startsWith("node_")){
          return Array.isArray(sourceState?.annotatableNodes) && sourceState.annotatableNodes.includes(id.substring(5));
        }
        for(const d of (sourceState?.devices || [])){
          if(!d) continue;
          if(d.id === id) return !!d.annotatable;
          for(const k of ["senders", "receivers"]){
            for(const t of Object.keys(d[k] || {})){
              for(const f of (d[k][t] || [])){ if(f && f.id === id) return !!f.annotatable; }
            }
          }
        }
      }catch(e){}
      return false;
    }
    function openLabelEditor(id:string, kind:"sender"|"receiver"|"device"|"node", name:string, alias:string,
                             node:{ id:string, name:string, alias:string }|undefined = undefined, notes:any = null){
      renameDialog.open({ id, kind, name, alias, annotatable: annotatableId(id), node, notes });
    }
    // The name's hover text: the NMOS name when an alias hides it, then the
    // IS-13 description and tags, one per line (both server-computed).
    function nameTip(name:string, alias:string, notes:any):string{
      return [name !== alias ? name : "", notes?.text || ""].filter((x)=>x).join("\n");
    }
    // A device that is alone in its node has no node header to rename the
    // node from: its card reads "<Node> - <Device>" and the dialog has both.
    function nodeOfCard(dev:any, grouped:boolean){
      return (!grouped && dev.nodeId) ? { id: dev.nodeId, name: dev.nodeLabelRaw || "", alias: dev.nodeAlias || "" } : undefined;
    }

    // Manufacturer and product of a card: the device's own, else its node's.
    // Under a node header only what the header does not say already.
    function cardAsset(dev:any, grouped:boolean):any{
      if(!grouped) return dev.asset || dev.nodeAsset;
      return dev.asset && dev.asset.text !== dev.nodeAsset?.text ? dev.asset : null;
    }

    // ----- Hidden in the Crosspoint -----
    // Set here, works there: the matrix never shows it, this page always
    // lists it, hatched.
    function toggleHidden(id:string){
      ServerConnector.post("togglehidden", { id }).catch((e:any)=>{
        ServerConnector.addFeedback({ message: (e && e.message) ? e.message : "Not changed", level: "error" });
      });
    }
    function hiddenTip(hidden:boolean, around = ""):string{
      return (hidden ? "Hidden in the Crosspoint – click to show it there" : "Hide in the Crosspoint") +
             (around ? "\nIts whole " + around + " is hidden there" : "");
    }
    // What around a flow is hidden too, if anything.
    function hiddenAround(dev:any):string{ return dev.nodeHidden ? "node" : dev.hidden ? "device" : ""; }
    // A device alone on its node has no node header: its eye shows and lifts
    // the node's own hiding as well, the node first.
    function cardHidden(dev:any, grouped:boolean):boolean{ return dev.hidden || (!grouped && dev.nodeHidden); }
    function toggleCardHidden(dev:any, grouped:boolean){
      toggleHidden(!grouped && dev.nodeHidden ? "node_" + dev.nodeId : dev.id);
    }

    // ----- Sorting number -----
    // The field reads "Sorting"; the number itself shows on hover and while
    // the field has focus, which is also the way in on a touch screen.
    // Sent on change (Enter or leaving the field). The server swaps with the
    // device that already holds the number; an empty field clears it.
    // Anything but digits puts the current number back, and so does a
    // request that fails.
    function showDeviceNum(input:HTMLInputElement, dev:DeviceRow){
      input.value = dev.num > 0 ? ("" + dev.num) : "";
    }
    function changeDeviceNum(dev:DeviceRow, e:Event){
      let input = e.currentTarget as HTMLInputElement;
      let v = input.value.trim();
      let newNum = v === "" ? -1 : (/^\d+$/.test(v) ? Number(v) : 0);
      if(!(newNum === -1 || (newNum > 0 && Number.isSafeInteger(newNum)))){
        showDeviceNum(input, dev);
        return;
      }
      ServerConnector.post("crosspoint", { action:"movedevice", devId: dev.id, newNum })
        .catch(()=>{ showDeviceNum(input, dev); });
    }
    function deviceNumKey(e:KeyboardEvent){
      if(e.key === "Enter"){ (e.currentTarget as HTMLInputElement).blur(); }
      if(e.key === "ArrowUp" || e.key === "ArrowDown"){ e.preventDefault(); }
    }

    // ----- SDP viewer modal -----
    let sdpModal:any;
    let sdpModalTitle:string = "";
    let sdpModalContent:string = "";

    // ----- Audio Monitor -----
    // Single-active widget: clicking the headphones on a different sender swaps the
    // player. Click again on the same sender closes it. Only one stream
    // playing at a time, simpler UX (and bandwidth). `audioMonitorEnabled`
    // mirrors settings.audioMonitor.enabled — when false the button is
    // hidden everywhere and active widgets get auto-closed.
    let audioMonitorEnabled:boolean = false;
    let monitorActiveId:string = "";
    let monitorActiveSdp:string = "";
    async function toggleMonitor(flow:SenderRow){
      if(monitorActiveId === flow.id){
        monitorActiveId = "";
        monitorActiveSdp = "";
        return;
      }
      const sdp = await senderSdp(flow);
      if(!sdp){
        alert("No SDP available for this sender yet — wait for the manifest fetch to complete or click SDP first.");
        return;
      }
      monitorActiveId = flow.id;
      monitorActiveSdp = sdp;
    }

    const SDP_UNAVAILABLE = "No SDP file available for this sender.\n\n" +
      "Possible reasons:\n" +
      " - sender is inactive\n" +
      " - manifest could not be loaded from the device\n" +
      " - sender is not NMOS-based";
    function openSdpView(flow:SenderRow){
      sdpModalTitle = flow.alias || flow.name || flow.id;
      sdpModalContent = "Loading SDP…";
      sdpModal.showModal();
      senderSdp(flow).then((sdp)=>{
        sdpModalContent = sdp || SDP_UNAVAILABLE;
      }).catch(()=>{ sdpModalContent = SDP_UNAVAILABLE; });
    }
    // Feedback state for the Copy button — flips to "Copied!" briefly.
    let sdpCopied:boolean = false;
    function copySdp(){
      let ok = false;
      // navigator.clipboard only exists in a secure context (HTTPS or
      // localhost). NMOS Crosspoint is typically served over plain HTTP on
      // a LAN IP, where navigator.clipboard is undefined — so we fall back
      // to the legacy execCommand("copy") path via a hidden textarea, which
      // works in non-secure contexts too.
      try{
        if(navigator.clipboard && typeof navigator.clipboard.writeText === "function"){
          navigator.clipboard.writeText(sdpModalContent)
            .then(()=>{ flashCopied(); })
            .catch(()=>{ copyFallback(); });
          return;
        }
      }catch(e){}
      copyFallback();
    }
    // Neither way worked: select the SDP in the dialog, so Ctrl/Cmd+C does it.
    function copyFallback(){
      if(legacyCopy(sdpModalContent)){ flashCopied(); return; }
      try{
        const pre = sdpModal?.querySelector(".det-sdp-content");
        const sel = window.getSelection();
        if(pre && sel){
          const range = document.createRange();
          range.selectNodeContents(pre);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }catch(e){}
      ServerConnector.addFeedback({ level:"warning", message:"The browser did not allow copying here. The SDP is selected: press Ctrl+C (Cmd+C on a Mac), or use Download." });
    }
    /** Save the SDP as a file. Same content as Copy, but a receiver that is
     *  configured by file (or a colleague on the phone) needs it as a .sdp,
     *  not on the clipboard. Built from a Blob URL — no server round trip,
     *  and it works on plain HTTP where the clipboard API is unavailable. */
    function downloadSdp(){
      try{
        downloadText(fileSafe(sdpModalTitle) + ".sdp", sdpModalContent, "application/sdp");
      }catch(e){
        ServerConnector.addFeedback({ level:"error", message:"Could not save the SDP: " + ((e as any)?.message || e) });
      }
    }

    let sdpCopiedTimer:any = null;
    function flashCopied(){
      sdpCopied = true;
      if(sdpCopiedTimer){ clearTimeout(sdpCopiedTimer); }
      sdpCopiedTimer = setTimeout(()=>{ sdpCopied = false; }, 1500);
    }

  </script>


  <div class="content-container details-page">

    <ul class="menu bg-base-200 menu-horizontal rounded-box filter-nav">
      <li>
        <label class="input input-ghost flex gap-2 det-search" use:OverlayMenuService.tooltip
               data-tooltip="Finds names, descriptions, tags, maker and product, format and codec, and addresses. && needs both, || either.">
          <input bind:value={filter.search} on:input={()=>changeFilter()} type="text" class="grow" placeholder="Search name, description, tag, format, IP" />
          <Icon src={MagnifyingGlass}></Icon>
        </label>
      </li>
      <li>
        <button class="det-expand-all" on:click={toggleExpandAll}
                use:OverlayMenuService.tooltip data-tooltip="{allExpanded ? "Collapse all devices" : "Expand all devices"}">
          <Icon src={allExpanded ? ChevronDoubleUp : ChevronDoubleDown}></Icon>
          <span>{allExpanded ? "Collapse all" : "Expand all"}</span>
        </button>
      </li>
      <li>
        <button class="det-select" class:active={selecting} on:click={toggleSelecting}
                use:OverlayMenuService.tooltip data-tooltip={selecting ? "Stop selecting" : "Select senders for an NMOS gateway device (another registry)"}>
          <Icon src={CheckCircle}></Icon>
          <span>Select</span>
        </button>
      </li>
      {#if (sourceState?.groupTagNames || []).length > 0}
      <li>
        <label class="det-group-by" use:OverlayMenuService.tooltip
               data-tooltip="Group the devices by a tag (IS-13 user tags, manufacturer, product, function) instead of by their NMOS node">
          <Icon src={Tag}></Icon>
          <select class="select select-ghost select-sm" bind:value={filter.groupBy} on:change={changeGroupBy} aria-label="Group devices by">
            <option value="">By node</option>
            {#each sourceState.groupTagNames as t (t.key)}
              <option value={t.key}>By {t.label} ({t.devices})</option>
            {/each}
          </select>
        </label>
      </li>
      {/if}
      <li class="nav-spacer"></li>
      {#if offlineDevices.length + staleFlows.length > 0}
      <li class="det-forget-offline-li">
        <button class="btn btn-sm det-flow-forget det-forget-offline" on:click={openForgetAllDialog}
                use:OverlayMenuService.tooltip data-tooltip="Forget everything the registry no longer has: offline devices and single senders/receivers that vanished from a device that is still online">
          Forget offline ({offlineDevices.length + staleFlows.length})
        </button>
      </li>
      {/if}
    </ul>


    <ScrollArea autoHide={false}>
    <div class="det-cards">
      {#each nodeGroups as grp (grp.key)}
      {@const nodeOpen = !grp.grouped || !(filter.collapsedNodes || []).includes(grp.key)}
      {@const inNode = grp.grouped && !grp.tag}
      <div class={grp.grouped ? "det-node-group" : "det-node-single"}>
      {#if grp.tag}
        <div class="det-node-head det-tag-head" on:click={()=>toggleNodeGroup(grp)}>
          <span class={"det-chevron" + (nodeOpen ? " det-chevron-open" : "")}>
            <Icon src={ChevronRight}></Icon>
          </span>
          <span class="det-tag-head-key">{tagName(filter.groupBy)}</span>
          <span class="det-node-name" class:det-tag-head-none={grp.label.startsWith("Without ")}
                use:OverlayMenuService.tooltip
                data-tooltip={headTip(grp.label, null, grp.tx, grp.rx, null, grp.devices.length, "Click to " + (nodeOpen ? "collapse" : "expand"))}>{grp.label}</span>
        </div>
      {:else if grp.grouped}
        {@const nodeDot = nodeGroupDotClass(grp)}
        {@const nodeUrl = (grp.devices.find(d => d.deviceUrl) || {deviceUrl:""}).deviceUrl}
        {@const nodeDev = grp.devices[0]}
        <!-- Tooltip sits on the NAME span, not the container — a container
             tooltip would fire on bubbled mouseover and override the dot's
             (GMID would never show). -->
        <div class="det-node-head" class:is-hidden={nodeDev.nodeHidden} on:click={()=>toggleNodeGroup(grp)}>
          <span class={"det-chevron" + (nodeOpen ? " det-chevron-open" : "")}>
            <Icon src={ChevronRight}></Icon>
          </span>
          <span class={"det-device-dot det-device-dot-" + nodeDot}
                use:OverlayMenuService.tooltip
                data-tooltip={dotTip(nodeRep(grp), nodeDot)}></span>
          <span class="det-node-name"
                use:OverlayMenuService.tooltip
                data-tooltip={headTip(grp.label, nodeDev.nodeNotes, grp.tx, grp.rx, grp.bandwidth, grp.devices.length, "Click to " + (nodeOpen ? "collapse" : "expand"))}>{grp.label}</span>
          <button on:click|stopPropagation={()=>openLabelEditor("node_" + grp.key, "node", nodeDev.nodeLabelRaw, nodeDev.nodeAlias || nodeDev.nodeLabelRaw, undefined, nodeDev.nodeNotes)}
                  class="det-icon-btn det-hover"
                  use:OverlayMenuService.tooltip data-tooltip="Edit name, description and tags">
            <Icon src={Pencil}></Icon>
          </button>
          <button on:click|stopPropagation={()=>toggleHidden("node_" + grp.key)} class="det-icon-btn" class:det-hover={!nodeDev.nodeHidden}
                  aria-label="Hidden in the Crosspoint" aria-pressed={nodeDev.nodeHidden}
                  use:OverlayMenuService.tooltip data-tooltip={nodeDev.nodeHidden ? "Whole node hidden in the Crosspoint – click to show it there" : "Hide the whole node in the Crosspoint, devices it gets later included"}>
            <Icon src={nodeDev.nodeHidden ? EyeSlash : Eye}></Icon>
          </button>
          <span class="det-head-actions det-hover">
            {#if nodeUrl}
              <a href={nodeUrl} target="_blank" rel="noopener noreferrer"
                 class="det-icon-btn det-icon-link"
                 on:click|stopPropagation
                 use:OverlayMenuService.tooltip data-tooltip="Open device web UI: {nodeUrl}">
                <Icon src={ArrowTopRightOnSquare}></Icon>
              </a>
            {/if}
          </span>
          <span class="det-head-spacer"></span>
          {#if nodeDev.nodeAsset}
            <span class="det-asset" use:OverlayMenuService.tooltip data-tooltip={nodeDev.nodeAsset.tooltip}>{nodeDev.nodeAsset.text}</span>
          {/if}
          <span class="det-num det-slot" use:OverlayMenuService.tooltip
                data-tooltip="Sorting number of the node: its devices take this number and the following ones, in their order; devices in the way move back. Empty clears their numbers.">
            <span class="det-num-label" aria-hidden="true">Sorting</span>
            <input type="text" inputmode="numeric" class="det-num-input" placeholder="#"
                   aria-label="Sorting number of the node"
                   value={nodeNumOf(grp) > 0 ? nodeNumOf(grp) : ""}
                   on:click|stopPropagation
                   on:keydown={deviceNumKey}
                   on:change={(e)=>changeNodeNum(grp, e)} />
          </span>
        </div>
      {/if}
      {#if nodeOpen}
      {#each grp.devices as dev (dev.id)}
        {@const isExpanded = filter.expanded.devices.includes(dev.id)}
        {@const dotClass = deviceDotClass(dev)}
        <div class="det-card {dev.available ? "" : "det-card-offline"} {grp.grouped ? "det-card-in-group" : ""}">

          <div class="det-card-head" class:is-hidden={dev.hidden || dev.nodeHidden} on:click={()=>toggleDevice(dev.id)}>
            <span class={"det-chevron" + (isExpanded ? " det-chevron-open" : "")}>
              <Icon src={ChevronRight}></Icon>
            </span>
            {#if !inNode}
              <!-- Status dot (with PTP) / web-UI link are node-level facts;
                   inside a node group they live once in the group header. -->
              <span class={"det-device-dot det-device-dot-" + dotClass}
                    use:OverlayMenuService.tooltip
                    data-tooltip={dotTip(dev, dotClass)}></span>
            {/if}
            <span class="det-card-title" use:OverlayMenuService.tooltip data-tooltip={headTip(dev.tooltip, dev.notes, dev.senders.length, dev.receivers.length, dev.bandwidth)}>{inNode ? dev.shortLabel : dev.label}</span>
            <button on:click|stopPropagation={()=>openLabelEditor(dev.id, "device", dev.name, dev.alias, nodeOfCard(dev, inNode), dev.notes)} class="det-icon-btn det-hover"
                    use:OverlayMenuService.tooltip data-tooltip="Edit name, description and tags">
              <Icon src={Pencil}></Icon>
            </button>
            {#if dev.channelMap}
              <button class="det-cm-pill"
                      on:click|stopPropagation={()=>cmDialog.open(dev.id)}
                      use:OverlayMenuService.tooltip
                      data-tooltip={dev.channelMap.error ? "IS-08 Channel Map — last read failed: " + dev.channelMap.error : "IS-08 Channel Map: which input channels feed which output channels"}>
                <Icon src={ArrowsRightLeft}></Icon>Channel Map{#if dev.channelMap.error}<span class="det-cm-pill-warn">!</span>{/if}
              </button>
            {/if}
            <button on:click|stopPropagation={()=>toggleCardHidden(dev, inNode)} class="det-icon-btn" class:det-hover={!cardHidden(dev, inNode)}
                    aria-label="Hidden in the Crosspoint" aria-pressed={cardHidden(dev, inNode)}
                    use:OverlayMenuService.tooltip data-tooltip={hiddenTip(cardHidden(dev, inNode), inNode && dev.nodeHidden ? "node" : "")}>
              <Icon src={cardHidden(dev, inNode) ? EyeSlash : Eye}></Icon>
            </button>
            <span class="det-head-actions det-hover">
              {#if dev.deviceUrl && !inNode}
                <a href={dev.deviceUrl} target="_blank" rel="noopener noreferrer"
                   class="det-icon-btn det-icon-link"
                   on:click|stopPropagation
                   use:OverlayMenuService.tooltip data-tooltip="Open device web UI: {dev.deviceUrl}">
                  <Icon src={ArrowTopRightOnSquare}></Icon>
                </a>
              {/if}
            </span>
            <span class="det-head-spacer"></span>
            {#if cardAsset(dev, inNode)}
              <span class="det-asset" use:OverlayMenuService.tooltip data-tooltip={cardAsset(dev, inNode).tooltip}>{cardAsset(dev, inNode).text}</span>
            {/if}
            {#if !dev.available}
              <button class="btn btn-sm det-device-forget"
                      on:click|stopPropagation={()=>openForgetDialog(dev)}
                      use:OverlayMenuService.tooltip
                      data-tooltip="Remove this offline device — releases its multicast leases and clears cached state.">
                Forget
              </button>
            {/if}
            <span class="det-num det-slot" use:OverlayMenuService.tooltip
                  data-tooltip="Sorting number: devices are listed by it, in the crosspoint and here. A number in use swaps with that device; empty clears it.">
              <span class="det-num-label" aria-hidden="true">Sorting</span>
              <input type="text" inputmode="numeric" class="det-num-input" placeholder="#"
                     aria-label="Sorting number"
                     value={dev.num > 0 ? dev.num : ""}
                     on:click|stopPropagation
                     on:keydown={deviceNumKey}
                     on:change={(e)=>changeDeviceNum(dev, e)} />
            </span>
          </div>

          {#if isExpanded}

            {#if dev.senders.length > 0}
              <div class="det-sec det-sec-tx">Senders · {dev.senders.length}</div>
              <table class="det-rows">
                <colgroup>
                  <col style="width:44px;"/>
                  <col style="width:30%;"/>
                  <col style="width:27%;"/>
                  <col/>
                  <col style="width:84px;"/>
                </colgroup>
                <tbody>
                {#each dev.senders as flow (flow.id)}
                  <tr class={"det-flow det-flow-tx det-flow-"+flow.type + (flow.active ? " is-active" : " is-inactive") + (flow.available ? "" : " is-unavailable") + (flow.hidden || dev.hidden || dev.nodeHidden ? " is-hidden" : "")}>
                    <td class="det-cell-type">
                      <span class={"cp-type cp-type-"+flow.type + (flow.active ? " active" : "") + (senderActivation ? " det-toggle-active" : "")}
                            on:click={()=>toggleSenderActive(flow)}
                            use:OverlayMenuService.tooltip
                            data-tooltip="{typeName(flow.type, flow.transport)} {flow.active ? "active" : "inactive"}{senderActivation ? (flow.active ? " – click to disable" : " – click to enable") : ""}">
                        <Icon src={getFlowTypeIcon(flow.type)}></Icon>
                      </span>
                    </td>
                    <td class="det-cell-name">
                      <div class="det-flow-name">
                        {#if selecting && flow.nmosId && flow.transport === "rtp"}
                          <input type="checkbox" class="checkbox checkbox-sm gw-check" checked={selected.has(flow.nmosId)}
                                 on:change={()=>toggleSel(flow.nmosId)} aria-label={"Select " + flow.alias} />
                        {/if}
                        {#if !flow.available}
                          <span class="det-flow-dot det-flow-dot-error"
                                use:OverlayMenuService.tooltip
                                data-tooltip="Sender no longer present in the NMOS registry"></span>
                        {/if}
                        {#if nameTip(flow.name, flow.alias, flow.notes)}
                          <span class="det-flow-name-text" use:OverlayMenuService.tooltip data-tooltip={nameTip(flow.name, flow.alias, flow.notes)}>{flow.alias}</span>
                        {:else}
                          <span class="det-flow-name-text">{flow.alias}</span>
                        {/if}
                        <button on:click={()=>openLabelEditor(flow.id, "sender", flow.name, flow.alias, undefined, flow.notes)} class="det-icon-btn det-hover"
                                use:OverlayMenuService.tooltip data-tooltip="Edit name, description and tags">
                          <Icon src={Pencil}></Icon>
                        </button>
                        {#if flow.channelSources.length > 0}
                          <button class="det-cm-hint" on:click={()=>cmDialog.open(dev.id)}
                                  use:OverlayMenuService.tooltip data-tooltip={cmSourcesTip(flow.channelSources)}>◂ {cmSourcesText(flow.channelSources)}</button>
                        {/if}
                        {#if flow.isVirtual}
                          <span class="det-virtual-badge"
                                use:OverlayMenuService.tooltip
                                data-tooltip="Virtual sender — multicast comes from the SDP pasted on the Setup page. Edit it there, not here.">
                            Virtual
                          </span>
                        {/if}
                        <button on:click={()=>toggleHidden(flow.id)} class="det-icon-btn" class:det-hover={!flow.hidden}
                                aria-label="Hidden in the Crosspoint" aria-pressed={flow.hidden}
                                use:OverlayMenuService.tooltip data-tooltip={hiddenTip(flow.hidden, hiddenAround(dev))}>
                          <Icon src={flow.hidden ? EyeSlash : Eye}></Icon>
                        </button>
                        {#if !flow.available && !flow.isVirtual}
                          <button class="btn btn-sm det-flow-forget"
                                  on:click|stopPropagation={()=>openForgetFlowDialog(dev.id, "sender", flow)}
                                  use:OverlayMenuService.tooltip
                                  data-tooltip="Remove this orphan sender — releases its multicast lease and clears the cached state.">
                            Forget
                          </button>
                        {/if}
                      </div>
                    </td>
                    <td class="det-cell-media">
                      <div class="det-media-line">
                        <span class="det-media-text" use:OverlayMenuService.tooltip data-tooltip={mediaText(flow)}>{mediaText(flow)}</span>
                        {#if flow.active && eventFlows[flow.id]}
                          <span class="det-media-bitrate">· <EventValue ev={eventFlows[flow.id]} /></span>
                        {:else if flow.active}
                          <span class="det-media-bitrate" use:OverlayMenuService.tooltip data-tooltip={bitrateTip(flow.bitrate, flow.type)}>· {renderBitrate(flow.bitrate)}</span>
                        {:else}
                          <span class="det-media-inactive">· inactive</span>
                        {/if}
                      </div>
                    </td>
                    <td class="det-cell-legs">
                      {#if flow.mxl}
                        <!-- BCP-007-03: no addresses, no ports — a domain and a
                             flow id, both set on the device, not here. -->
                        <div class="det-mxl" use:OverlayMenuService.tooltip
                             data-tooltip={"MXL (BCP-007-03)\nDomain: " + (flow.mxl.domainId || "—") + "\nFlow: " + (flow.mxl.flowId || "—")}>
                          <span class="det-mxl-tag">MXL</span>
                          <span class="det-mxl-id">{flow.mxl.flowId ? flow.mxl.flowId.substring(0, 8) : "no flow"}</span>
                          <span class="det-media-muted">@ {flow.mxl.domainId ? flow.mxl.domainId.substring(0, 8) : "auto"}</span>
                        </div>
                      {:else if flow.is07}
                        <!-- IS-07: a WebSocket server or an MQTT broker, set on
                             the device, not here. -->
                        <div class="det-mxl" use:OverlayMenuService.tooltip data-tooltip={flow.is07.tip}>
                          <span class="det-mxl-tag">{flow.is07.tag}</span>
                          <span class="det-mxl-id">{flow.is07.host}</span>
                        </div>
                      {:else if flow.legs.length === 0}
                        <span class="det-media-muted">—</span>
                      {:else}
                        <div class="det-legs">
                        {#each flow.legs as leg, li}
                          {@const isDup = flow.active && !!leg.dup}
                          {@const lKey = legKey(flow.id, leg.index)}
                          {@const isEditing = editingFlow === flow.id}
                          <div class="det-leg {isDup ? "det-leg-duplicate" : ""}">
                            {#if isEditing}
                              {@const liveConflict = findActiveLegConflict(flow.id, leg.index, legEditIps[leg.index] || "")}
                              <span class="det-leg-label">Leg {leg.index+1}</span>
                              <input type="text" class="det-leg-input det-leg-input-ip-{lKey.replace(/[:]/g,"_")} {liveConflict ? "det-leg-input-warn" : ""}"
                                     bind:value={legEditIps[leg.index]}
                                     on:keydown={(e)=>legEditKey(e, flow)}
                                     use:OverlayMenuService.tooltip
                                     data-tooltip={sourceState?.multicastDhcp ? "Empty = the address reserved for this sender in the multicast pool, 0.0.0.0 = a new one from the pool" : ""}
                                     placeholder="239.x.x.x" size="14" />
                              <span class="det-leg-colon">:</span>
                              <input type="number" class="det-leg-input det-leg-input-port"
                                     bind:value={legEditPorts[leg.index]}
                                     on:keydown={(e)=>legEditKey(e, flow)}
                                     placeholder="5004" min="1" max="65535" />
                              <!-- Save/Cancel only under the LAST leg: one
                                   click writes every leg of this sender in a
                                   single PATCH. -->
                              {#if li === flow.legs.length - 1}
                                <button class="btn btn-xs btn-success det-leg-btn" on:click={()=>commitLegEdit(flow)}>Save</button>
                                <button class="btn btn-xs btn-ghost det-leg-btn" on:click={cancelLegEdit}>Cancel</button>
                                {#if legEditError}
                                  <span class="text-error det-leg-error">{legEditError}</span>
                                {/if}
                              {/if}
                              {#if liveConflict && !legEditError}
                                <span class="text-warning det-leg-warning"
                                      use:OverlayMenuService.tooltip
                                      data-tooltip="Multicast {legEditIps[leg.index]} is already used on Leg {leg.index+1} by another active sender.">
                                  ⚠ Already used by {liveConflict.alias}
                                </span>
                              {/if}
                            {:else}
                              {#if !flow.isVirtual && (!flow.transport || flow.transport === "rtp")}
                                <button class="det-icon-btn det-hover" on:click={()=>startLegEdit(flow, leg.index)}
                                        use:OverlayMenuService.tooltip data-tooltip={flow.legs.length > 1 ? "Edit Multicast / Port (both legs, one PATCH)" : "Edit Multicast / Port"}>
                                  <Icon src={Pencil}></Icon>
                                </button>
                              {:else}
                                <!-- Same footprint as the pencil so virtual-sender
                                     legs line up with everything else. -->
                                <span class="det-icon-btn" style="visibility:hidden;"></span>
                              {/if}
                              <!-- SSM source IP lives in the tooltip so revealing
                                   it never widens the leg and reflows the row. -->
                              <span class="det-leg-value" use:OverlayMenuService.tooltip data-tooltip={leg.srcIp ? "Source IP (SSM filter): " + leg.srcIp : ""}>{leg.dstIp || "—"}<span class="det-leg-colon">:</span>{leg.dstPort || "—"}</span>
                              {#if isDup}
                                <span class="text-error det-dup-hint" use:OverlayMenuService.tooltip data-tooltip="Multicast {leg.dstIp} (Leg {leg.index+1}) is also used by: {leg.dupText || "another active sender"}">DUP</span>
                              {/if}
                            {/if}
                          </div>
                        {/each}
                        </div>
                      {/if}
                    </td>
                    <td class="det-cell-actions">
                      {#if monitorActiveId === flow.id}
                        <AudioMonitorPlayer
                          senderId={flow.id}
                          sdp={monitorActiveSdp} />
                      {/if}
                      {#if audioMonitorEnabled && flow.type === "audio"}
                        <button class={"det-icon-btn det-listen-btn" + (monitorActiveId === flow.id ? " is-active" : " det-hover")}
                                on:click={()=>toggleMonitor(flow)}
                                use:OverlayMenuService.tooltip
                                data-tooltip={monitorActiveId === flow.id ? "Stop listening" : "Listen (audio monitor)"}>
                          <Headphones />
                        </button>
                      {/if}
                      {#if !flow.mxl && !isEventTransport(flow.transport)}
                      <button class="det-icon-btn det-hover" on:click={()=>openSdpView(flow)}
                              use:OverlayMenuService.tooltip data-tooltip="Show SDP file">
                        <Icon src={DocumentText}></Icon>
                      </button>
                      {/if}
                    </td>
                  </tr>
                {/each}
                </tbody>
              </table>
            {/if}


            {#if dev.receivers.length > 0}
              <div class="det-sec det-sec-rx">Receivers · {dev.receivers.length}</div>
              <table class="det-rows">
                <colgroup>
                  <col style="width:44px;"/>
                  <col style="width:30%;"/>
                  <col style="width:27%;"/>
                  <col/>
                  <col style="width:52px;"/>
                </colgroup>
                <tbody>
                {#each dev.receivers as recv (recv.id)}
                  <tr class={"det-flow det-flow-rx det-flow-"+recv.type + (recv.active ? " is-active" : " is-inactive") + (recv.available ? "" : " is-unavailable") + (recv.hidden || dev.hidden || dev.nodeHidden ? " is-hidden" : "")}>
                    <td class="det-cell-type">
                      <span class={"cp-type det-toggle-active cp-type-"+recv.type + (recv.active ? " active" : "")}
                            on:click={()=>toggleReceiverActive(recv)}
                            use:OverlayMenuService.tooltip
                            data-tooltip={typeName(recv.type, recv.transport)
                              + " " + (recv.active ? "active – click to disable" : "inactive – click to enable")
                              + (recv.connectedSenderLabel ? "\nConnected sender: " + recv.connectedSenderLabel : "")}>
                        <Icon src={getFlowTypeIcon(recv.type)}></Icon>
                      </span>
                    </td>
                    <td class="det-cell-name">
                      <div class="det-flow-name">
                        {#if !recv.available}
                          <span class="det-flow-dot det-flow-dot-error"
                                use:OverlayMenuService.tooltip
                                data-tooltip="Receiver no longer present in the NMOS registry"></span>
                        {/if}
                        {#if nameTip(recv.name, recv.alias, recv.notes)}
                          <span class="det-flow-name-text" use:OverlayMenuService.tooltip data-tooltip={nameTip(recv.name, recv.alias, recv.notes)}>{recv.alias}</span>
                        {:else}
                          <span class="det-flow-name-text">{recv.alias}</span>
                        {/if}
                        <button on:click={()=>openLabelEditor(recv.id, "receiver", recv.name, recv.alias, undefined, recv.notes)} class="det-icon-btn det-hover"
                                use:OverlayMenuService.tooltip data-tooltip="Edit name, description and tags">
                          <Icon src={Pencil}></Icon>
                        </button>
                        {#if recv.channelTargets.length > 0}
                          <button class="det-cm-hint" on:click={()=>cmDialog.open(dev.id)}
                                  use:OverlayMenuService.tooltip data-tooltip={"Its channels feed: " + cmTargetsText(recv.channelTargets)}>▸ {cmTargetsText(recv.channelTargets)}</button>
                        {/if}
                        <button on:click={()=>toggleHidden(recv.id)} class="det-icon-btn" class:det-hover={!recv.hidden}
                                aria-label="Hidden in the Crosspoint" aria-pressed={recv.hidden}
                                use:OverlayMenuService.tooltip data-tooltip={hiddenTip(recv.hidden, hiddenAround(dev))}>
                          <Icon src={recv.hidden ? EyeSlash : Eye}></Icon>
                        </button>
                        {#if !recv.available}
                          <button class="btn btn-sm det-flow-forget"
                                  on:click|stopPropagation={()=>openForgetFlowDialog(dev.id, "receiver", recv)}
                                  use:OverlayMenuService.tooltip
                                  data-tooltip="Remove this orphan receiver — clears the cached state.">
                            Forget
                          </button>
                        {/if}
                      </div>
                    </td>
                    <td class="det-cell-media">
                      <div class="det-media-line">
                        <span class="det-media-text" use:OverlayMenuService.tooltip data-tooltip={mediaText(recv)}>{mediaText(recv)}</span>
                        {#if recv.active && eventFlows[recv.id]}
                          <span class="det-media-bitrate">· <EventValue ev={eventFlows[recv.id]} /></span>
                        {:else if recv.active}
                          <span class="det-media-bitrate" use:OverlayMenuService.tooltip data-tooltip={bitrateTip(recv.bitrate, recv.type)}>· {renderBitrate(recv.bitrate)}</span>
                        {:else}
                          <span class="det-media-inactive">· inactive</span>
                        {/if}
                      </div>
                    </td>
                    <td class="det-cell-legs">
                      {#if recv.isMxl}
                        <div class="det-mxl" use:OverlayMenuService.tooltip
                             data-tooltip={recv.mxl ? "MXL (BCP-007-03)\nReads flow: " + (recv.mxl.flowId || "—") + "\nSender's domain: " + (recv.mxl.domainId || "—") + "\n(a receiver staged with domain \"auto\" may read a replica in another domain)" : "MXL receiver — nothing connected"}>
                          <span class="det-mxl-tag">MXL</span>
                          {#if recv.mxl && recv.mxl.flowId}
                            <span class="det-mxl-id">{recv.mxl.flowId.substring(0, 8)}</span>
                            <span class="det-media-muted">@ {recv.mxl.domainId ? recv.mxl.domainId.substring(0, 8) : "auto"}</span>
                          {:else}
                            <span class="det-media-muted">—</span>
                          {/if}
                        </div>
                      {:else if recv.is07}
                        <div class="det-mxl" use:OverlayMenuService.tooltip data-tooltip={recv.is07.tip}>
                          <span class="det-mxl-tag">{recv.is07.tag}</span>
                          <span class="det-mxl-id">{recv.is07.host}</span>
                        </div>
                      {:else if recv.legs.length === 0}
                        <span class="det-media-muted">—</span>
                      {:else}
                        <div class="det-legs">
                        {#each recv.legs as leg}
                          <div class="det-leg det-leg-readonly">
                            <span class="det-leg-value" use:OverlayMenuService.tooltip data-tooltip={leg.srcIp ? "Source IP (SSM filter): " + leg.srcIp : ""}>{leg.dstIp || "—"}{leg.dstPort ? ":"+leg.dstPort : ""}</span>
                          </div>
                        {/each}
                        </div>
                      {/if}
                    </td>
                    <td class="det-cell-actions"></td>
                  </tr>
                {/each}
                </tbody>
              </table>
            {/if}

          {/if}
        </div>
      {/each}
      {/if}
      </div>
      {/each}

      {#if deviceList.length === 0}
        <div class="det-empty">No devices available.</div>
      {/if}
    </div>
    </ScrollArea>
  </div>


  <ChannelMapDialog bind:this={cmDialog} state={sourceState} />

  <dialog bind:this={sdpModal} class="modal">
    <div class="modal-box det-sdp-modal">
      <form method="dialog">
        <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
      </form>
      <h3 class="font-bold text-lg">SDP – {sdpModalTitle}</h3>
      <pre class="det-sdp-content">{sdpModalContent}</pre>
      <div class="modal-action">
        <button on:click={copySdp} class="btn {sdpCopied ? "btn-success" : ""}">{sdpCopied ? "Copied!" : "Copy"}</button>
        <button on:click={downloadSdp} class="btn">Download</button>
        <form method="dialog">
          <button class="btn">Close</button>
        </form>
      </div>
    </div>
  </dialog>


  <dialog bind:this={forgetModal} class="modal">
    <div class="modal-box">
      <form method="dialog">
        <button on:click={cancelForget} class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
      </form>
      <h3 class="font-bold text-lg">Forget device?</h3>
      {#if forgetDevice}
        <p class="det-forget-text">
          <strong>{forgetDevice.label}</strong> is offline. Forgetting will:
        </p>
        <ul class="det-forget-list">
          <li>release its multicast leases ({forgetDevice.senders.length} TX) back into the pool</li>
          <li>remove the cached crosspoint state (aliases, sort numbers, …)</li>
          <li>if the device comes back online later, it will be treated as a fresh device</li>
        </ul>
      {/if}
      <div class="modal-action">
        <button on:click={cancelForget} class="btn">Cancel</button>
        <button on:click={confirmForget} class="btn btn-error">Forget</button>
      </div>
    </div>
  </dialog>

  <dialog bind:this={forgetAllModal} class="modal">
    <div class="modal-box">
      <form method="dialog">
        <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
      </form>
      <h3 class="font-bold text-lg">Forget everything the registry dropped?</h3>
      <p class="det-forget-text">
        This forgets <strong>{offlineDevices.length}</strong> offline device{offlineDevices.length === 1 ? "" : "s"}{#if staleFlows.length > 0}{" "}
        and <strong>{staleFlows.length}</strong> stray sender{staleFlows.length === 1 ? "" : "s"}/receiver{staleFlows.length === 1 ? "" : "s"} on devices that are still online{/if}:
        multicast leases go back into the pool, the cached crosspoint state
        (aliases, sort numbers, …) is cleared, and anything that comes back
        online later is treated as fresh.
      </p>
      <ul class="det-forget-list det-forget-list-scroll">
        {#each offlineDevices as d}
          <li>{d.displayLabel || d.alias || d.name || d.id}</li>
        {/each}
        {#each staleFlows as f}
          <li>{f.label}</li>
        {/each}
      </ul>
      <div class="modal-action">
        <form method="dialog"><button class="btn">Cancel</button></form>
        <button on:click={confirmForgetAll} class="btn btn-error">Forget all</button>
      </div>
    </div>
  </dialog>


  <RenameDialog bind:this={renameDialog} />
  <GatewayDeviceDialog bind:this={gatewayDeviceDialog} {gateways} names={gwNames} />
  {#if selecting}
    <div class="gw-bar">
      <strong>{selected.size} {selected.size === 1 ? "sender" : "senders"} selected</strong>
      <button class="btn btn-sm btn-primary" disabled={selected.size === 0} on:click={newGatewayDevice}>New device from selection…</button>
      <span class="gw-pick">
        <button class="btn btn-sm" disabled={selected.size === 0} on:click={()=>{ pickOpen = !pickOpen; }}>Add to device…</button>
        {#if pickOpen}
          <div class="gw-pick-menu">
            {#each gateways as g (g.id)}
              <div class="gw-pick-gw">{g.name}</div>
              {#each g.devices as d (d.id)}
                <button on:click={()=>addToGatewayDevice(g, d)}>{d.name} <span class="opacity-60">· {d.senders.length}</span></button>
              {/each}
              {#if g.devices.length === 0}<div class="gw-pick-none">No devices yet</div>{/if}
            {/each}
            {#if gateways.length === 0}<div class="gw-pick-none">No NMOS gateway yet: add one on the Setup page.</div>{/if}
          </div>
        {/if}
      </span>
      <span class="opacity-60 text-sm">RTP senders only</span>
      <button class="btn btn-sm btn-ghost" on:click={endSelecting}>Cancel</button>
    </div>
  {/if}
