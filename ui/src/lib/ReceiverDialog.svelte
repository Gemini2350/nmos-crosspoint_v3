<script lang="ts">
  // A receiver of the Crosspoint matrix, on click of its glyph: BCP-008
  // status (first, when it has a monitor), what it takes now (Stream: from
  // which sender, where, what it accepts, Disconnect), the SDP of that sender
  // and -- when it is an input of an IS-08 Channel Map -- which output
  // channels its channels feed, switchable. The rows are the backend's
  // (receiverCard); the dialog follows the crosspoint state while open.
  import ServerConnector from "./ServerConnector/ServerConnectorService";
  import OverlayMenuService from "./OverlayMenu/OverlayMenuService";
  import Bcp008Panel from "./Bcp008Panel.svelte";
  import NameEditor from "./NameEditor.svelte";
  import LinkOffset from "./LinkOffset.svelte";
  import { switchFlow } from "./activation";
  import { monitorStateName, monitorClassVal } from "./bcp008";
  import { copyText, downloadText, fileSafe } from "./clipboard";
  import { cmColor, wantsOf, routable, cellClassFromInput, stagedCount, channelRowLabel, outputHeading, stickyGrid, inputStarts } from "./channelMap";
  import type { Want } from "./channelMap";

  export let state:any = null;          // the "crosspoint" sync object
  export let bcp008On:boolean = true;
  /** Disconnect the way the matrix does (prepared, or at once with Auto-Take). */
  export let onDisconnect:(dev:any, flow:any) => void = () => {};
  /** Open the device's whole Channel Map window. */
  export let onOpenMap:(devId:string) => void = () => {};

  let dialog:HTMLDialogElement;
  let isOpen = false;
  let flowId = "";
  let tab = "";
  let flow:any = null;
  let dev:any = null;

  function findFlow(st:any, side:string, id:string){
    for(const d of (st?.devices || [])){
      for(const t of Object.keys(d?.[side] || {})){
        for(const f of (d[side][t] || [])){
          if(f && f.id === id) return { dev: d, flow: f };
        }
      }
    }
    return null;
  }
  $: hit = (isOpen && flowId) ? findFlow(state, "receivers", flowId) : null;
  $: if(hit){ flow = hit.flow; dev = hit.dev; }

  $: nmosId = (flow && typeof flow.id === "string" && flow.id.startsWith("nmos_")) ? flow.id.substring(5) : "";
  $: family = flow?.capabilities?.transport || "";
  $: hasBcp = bcp008On && !!flow?.monitor;
  $: senderId = flow?.connectedSenderId || "";
  $: hasSdp = !!flow && !!flow.active && !!senderId && (family === "rtp" || family === "");
  $: cm = dev?.channelMap || null;
  $: myInputs = (cm && nmosId) ? ((cm.inputs || []) as any[]).map((inp, k) => ({ ...inp, k })).filter((inp) => inp.receiverId === nmosId && (inp.channels || []).length > 0) : [];
  $: myStarts = inputStarts(myInputs, 2);
  $: tabs = [hasBcp ? "BCP-008" : "", "Stream", hasSdp ? "SDP" : "", myInputs.length > 0 ? "IS-08" : ""].filter((t) => !!t);
  $: if(isOpen && tabs.length > 0 && !tabs.includes(tab)){ tab = tabs[0]; }
  $: formatRow = (flow?.card?.rows || []).find((r:any) => r.k === "Format");
  $: subLine = [dev?.displayLabel || dev?.alias || dev?.name || "", formatRow ? formatRow.v : ""].filter((x) => !!x).join(" · ");
  $: infoRows = (flow?.card?.rows || []).filter((r:any) => r.k !== "Format");

  /** Open on a receiver: BCP-008 first when it has a monitor. */
  export function open(f:any){
    flowId = f.id;
    flow = f;
    const h = findFlow(state, "receivers", f.id);
    dev = h ? h.dev : null;
    tab = (bcp008On && f.monitor) ? "BCP-008" : "Stream";
    sdpText = ""; sdpFor = ""; sdpCopied = false;
    counters = null; countersKey = "";
    activeKey = ""; touched = false; cmBusy = false; cmError = "";
    isOpen = true;
    dialog.showModal();
  }
  function onClose(){ isOpen = false; flowId = ""; }

  // ----- Header: activation (master_enable, as on Details) -----
  function toggleActive(){
    if(!flow) return;
    switchFlow("receiver", flow);
  }

  // ----- BCP-008 -----
  let counters:any[] | null = null;
  let countersKey = "";
  function fetchCounters(){
    counters = null;
    ServerConnector.post("bcp008Counters", { id: flowId }).then((r:any)=>{
      counters = (r && r.data && Array.isArray(r.data.groups)) ? r.data.groups : [];
    }).catch(()=>{ counters = []; });
  }
  $: if(isOpen && tab === "BCP-008" && flow?.monitor){
    const k = flowId + "|" + flow.monitor.status + "|" + flow.monitor.counter;
    if(k !== countersKey){ countersKey = k; fetchCounters(); }
  }
  function resetCounters(){
    ServerConnector.post("bcp008Reset", { id: flowId }).then(()=>{ countersKey = ""; }).catch((e:any)=>{
      ServerConnector.addFeedback({ message: "Counter reset failed: " + (e?.message || e), level: "error" });
    });
  }

  // ----- SDP of the sender it takes -----
  const SDP_UNAVAILABLE = "No SDP file available for the sender this receiver takes.\n\nPossible reasons:\n - the sender is inactive\n - its manifest could not be loaded from the device\n - the sender is not NMOS-based";
  let sdpText = "";
  let sdpFor = "";
  let sdpCopied = false;
  let sdpCopiedTimer:any = null;
  $: if(isOpen && tab === "SDP" && sdpFor !== flowId + "|" + senderId){ loadSdp(); }
  function loadSdp(){
    sdpFor = flowId + "|" + senderId;
    const sender = findFlow(state, "senders", senderId);
    if(sender?.flow?.sdp){ sdpText = sender.flow.sdp; return; }
    sdpText = "Loading SDP…";
    ServerConnector.post("getSenderSdp", { id: senderId }).then((r:any)=>{
      sdpText = (r && r.data && typeof r.data.sdp === "string" && r.data.sdp) ? r.data.sdp : SDP_UNAVAILABLE;
    }).catch(()=>{ sdpText = SDP_UNAVAILABLE; });
  }
  async function copySdp(){
    if(await copyText(sdpText)){
      sdpCopied = true;
      if(sdpCopiedTimer) clearTimeout(sdpCopiedTimer);
      sdpCopiedTimer = setTimeout(()=>{ sdpCopied = false; }, 1500);
      return;
    }
    ServerConnector.addFeedback({ level: "warning", message: "The browser did not allow copying here. Select the SDP and press Ctrl+C (Cmd+C on a Mac), or use Download." });
  }
  function saveSdp(){
    const name = (flow?.connectedSenderLabel || "sender").split(" / ").pop() || "sender";
    try{ downloadText(fileSafe(name) + ".sdp", sdpText, "application/sdp"); }
    catch(e:any){ ServerConnector.addFeedback({ level: "error", message: "Could not save the SDP: " + (e?.message || e) }); }
  }

  // ----- IS-08: where this receiver's channels go -----
  let wanted:{ [outputId:string]: Want[] } = {};
  let activeKey = "";
  let touched = false;
  let cmBusy = false;
  let cmError = "";
  $: outputs = (cm?.outputs || []) as any[];
  $: active = Object.fromEntries(outputs.map((o) => [o.id, wantsOf(o)])) as { [id:string]: Want[] };
  function syncWanted(a:{ [id:string]: Want[] }){
    const k = JSON.stringify(a);
    if(k === activeKey) return;
    activeKey = k;
    if(!touched) wanted = JSON.parse(k);
  }
  $: syncWanted(active);
  $: staged = outputs.reduce((n, o) => n + stagedCount(wanted[o.id] || [], active[o.id] || []), 0);
  function pick(out:any, n:number, inputId:string, ch:number){
    if(!routable(out, inputId) || cmBusy) return;
    const list = (wanted[out.id] || []).slice();
    const w = list[n];
    list[n] = (w && w.input === inputId && w.channel === ch) ? { input: null, channel: null } : { input: inputId, channel: ch };
    wanted = { ...wanted, [out.id]: list };
    touched = true;
    cmError = "";
  }
  function resetMap(){ touched = false; activeKey = ""; cmError = ""; syncWanted(active); }
  function rereadMap(){
    if(!dev) return;
    ServerConnector.post("channelMapRead", { id: dev.id }).catch((e:any)=>{ cmError = e?.message || "Re-read failed."; });
  }
  function takeMap(){
    if(!dev || staged === 0) return;
    const changes:{ [id:string]: Want[] } = {};
    for(const o of outputs){
      if(stagedCount(wanted[o.id] || [], active[o.id] || []) > 0) changes[o.id] = wanted[o.id];
    }
    cmBusy = true; cmError = "";
    ServerConnector.post("channelMapTake", { id: dev.id, outputs: changes }).then(()=>{
      touched = false; activeKey = "";
    }).catch((e:any)=>{
      cmError = e?.message || "The device did not take the Channel Map.";
    }).finally(()=>{ cmBusy = false; });
  }
  function openMap(){
    if(!dev) return;
    const id = dev.id;
    dialog.close();
    onOpenMap(id);
  }
  // The heading over each run of outputs says what they are.
  function outputKind(o:any){ return o.channels.length + " ch"; }
</script>

<dialog bind:this={dialog} class="modal" on:close={onClose}>
  <div class="modal-box sd-box">
    <form method="dialog">
      <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
    </form>
    {#if flow}
      <div class="sd-head">
        <h3>{flow.alias || flow.name}</h3>
        {#if hasBcp}<span class={"cp-monitor-state " + monitorClassVal(flow.monitor.status)}>{monitorStateName(flow.monitor.status)}</span>{/if}
        {#if !flow.available}<span class="cp-monitor-state">Unavailable</span>{/if}
        <label class="sd-active" use:OverlayMenuService.tooltip data-tooltip={flow.active ? "Active – switch off to deactivate (master_enable)" : "Inactive – switch on to activate (master_enable)"}>
          Active <input type="checkbox" class="toggle toggle-sm" checked={!!flow.active} disabled={!flow.available} on:click|preventDefault={toggleActive} />
        </label>
      </div>
      {#if subLine}<div class="sd-sub">{subLine}</div>{/if}

      <div class="sd-tabs" role="tablist">
        {#each tabs as t}
          <button role="tab" aria-selected={tab === t} class:on={tab === t} on:click={()=>{ tab = t; if(t === "SDP"){ sdpFor = ""; } }}>{t}{#if t === "BCP-008" && hasBcp && flow.monitor.status >= 2}<i class={"cp-monitor-dot " + monitorClassVal(flow.monitor.status)}></i>{/if}{#if t === "IS-08" && staged > 0}<i class="sd-tab-staged"></i>{/if}</button>
        {/each}
      </div>

      <div class="sd-body">
      {#if tab === "BCP-008" && hasBcp}
        <Bcp008Panel monitor={flow.monitor} {counters} />
        <div class="sd-actions">
          <button class="btn" on:click={resetCounters}>Reset counters &amp; messages</button>
        </div>

      {:else if tab === "Stream"}
        <NameEditor {flow} />
        {#if family === "rtp" && nmosId}<LinkOffset {flow} />{/if}
        {#if infoRows.length > 0}
          <div class="sd-info">
            {#each infoRows as r}<span class="sd-h">{r.k}</span><span class={"sd-v" + (r.tone ? " sd-v-" + r.tone : "") + (r.k === "From" && !r.tone ? " sd-v-strong" : "")}>{r.v}</span>{/each}
          </div>
        {/if}
        <div class="sd-actions">
          <button class="btn sd-disconnect" on:click={()=>onDisconnect(dev, flow)} disabled={!flow.active}
                  use:OverlayMenuService.tooltip data-tooltip={flow.active ? (flow.connectedSenderLabel ? "Disconnect from " + flow.connectedSenderLabel : "Disconnect") : "Not connected"}>Disconnect</button>
        </div>

      {:else if tab === "SDP"}
        <div class="sd-note sd-note-top">The SDP of the sender it takes{flow.connectedSenderLabel ? " (" + flow.connectedSenderLabel + ")" : ""}.</div>
        <pre class="sd-pre">{sdpText}</pre>
        <div class="sd-actions">
          <button class="btn" class:sd-copied={sdpCopied} on:click={copySdp}>{sdpCopied ? "Copied!" : "Copy"}</button>
          <button class="btn" on:click={saveSdp}>Download</button>
        </div>

      {:else if tab === "IS-08" && myInputs.length > 0}
        {#if cm.error}<div class="sd-error">Last read failed: {cm.error}</div>{/if}
        <div class="sd-cm-scroll">
          <!-- Signal flow as in the Crosspoint and the Channel Map window:
               this receiver's channels (the source) across the top, every
               output of the device (the destinations) down the left. -->
          <div class="cmw-grid" use:stickyGrid={2} style={"grid-template-columns: auto auto " + myInputs.map((inp) => "repeat(" + inp.channels.length + ", 22px)").join(" ")}>
            <span class="cmw-corner" style="grid-column: 1 / span 2; grid-row: 1 / span 2"><span class="cmw-axis cmw-axis-in">Inputs <b>→</b></span><span class="cmw-axis cmw-axis-out">Outputs <b>→</b></span></span>
            <span class="cmw-headbg" style="grid-column: 1 / -1; grid-row: 1 / span 2"></span>
            {#each myInputs as inp, ii}
              <span class="cmw-in" style={"grid-row: 1; top: 0; grid-column: " + myStarts[ii] + " / span " + inp.channels.length + "; --c:" + cmColor(inp.k)}
                    use:OverlayMenuService.tooltip data-tooltip={inp.name + (inp.deviceName ? "\nOn the device: " + inp.deviceName : "") + "\n" + inp.channels.length + " ch" + (inp.blockSize > 1 ? ", routes in blocks of " + inp.blockSize : "") + (inp.reordering ? "" : ", keeps channel order")}><span>{inp.name}</span></span>
            {/each}
            {#each myInputs as inp, ii}
              {#each inp.channels as label, c}
                <span class="cmw-num" style={"grid-row: 2; top: var(--t1); grid-column: " + (myStarts[ii] + c)} use:OverlayMenuService.tooltip data-tooltip={label || ""}>{c + 1}</span>
              {/each}
            {/each}
            {#each outputs as o, oi (o.id)}
              {@const head = outputHeading(outputs, oi)}
              {#if head}
                <span class="cmw-oband" class:cmw-band-net={head.net}><span use:OverlayMenuService.tooltip data-tooltip={head.tip}>{head.label}</span></span>
              {/if}
              <span class="cmw-sep"></span>
              {#each o.channels as och, n}
                {#if n === 0}
                  <span class="cmw-out" style={"grid-row: span " + o.channels.length}
                        use:OverlayMenuService.tooltip data-tooltip={o.name + (o.deviceName ? "\nOn the device: " + o.deviceName : "") + (o.mayMute ? "" : "\nNo silent channels")}><span class="cmw-out-name" style="top: var(--t2)">{o.name}<small>{outputKind(o)}</small></span></span>
                {/if}
                <span class="cmw-ch" style="left: var(--l1)" use:OverlayMenuService.tooltip data-tooltip={och.label || ""}>{channelRowLabel(och.label, n)}</span>
                {#each myInputs as inp}
                  {#each inp.channels as label, c}
                    <button class={cellClassFromInput(o, wanted[o.id]?.[n], active[o.id]?.[n], inp.id, c + 1)} style={"--c:" + cmColor(inp.k)}
                            disabled={!routable(o, inp.id)} aria-label={o.name + " channel " + (n + 1) + " from " + inp.name + " " + (c + 1)}
                            on:click={()=>pick(o, n, inp.id, c + 1)}></button>
                  {/each}
                {/each}
              {/each}
            {/each}
          </div>
        </div>
        <div class="sd-cm-foot">
          <button class="btn btn-sm sd-open" on:click={openMap}>Open the whole Channel Map</button>
          {#if staged > 0}<span class="sd-cm-staged sd-cm-staged-mid">{staged} {staged === 1 ? "change" : "changes"} staged</span>{/if}
          <button class="btn btn-sm" on:click={rereadMap} use:OverlayMenuService.tooltip data-tooltip="Read the device's Channel Map again (IS-08 sends no notifications)">Re-read</button>
          <button class="btn btn-sm" on:click={resetMap} disabled={staged === 0}>Reset</button>
          <button class="btn btn-sm sd-take" on:click={takeMap} disabled={staged === 0 || cmBusy}>{cmBusy ? "Taking…" : "Take"}</button>
        </div>
        {#if cmError}<div class="sd-error">{cmError}</div>{/if}
      {/if}
      </div>
    {/if}
  </div>
</dialog>
