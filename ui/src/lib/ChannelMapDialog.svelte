<script lang="ts">
  // The whole IS-08 Channel Map of a device, as a window (Details page,
  // "Channel Map"): every output -- senders and local outputs -- against
  // every input. Clicks are staged; Take sends all staged outputs in ONE
  // activation (channelMapTake), checked by the backend against the
  // device's capabilities first. Order, names and caps come from the
  // backend (is08.ts); the window follows the crosspoint state while open.
  // Only the crosspoints near the view are rendered (channelMap.ts,
  // cmBodyRows): a large device has hundreds of thousands.
  import ServerConnector from "./ServerConnector/ServerConnectorService";
  import OverlayMenuService from "./OverlayMenu/OverlayMenuService";
  import { cmColor, wantsOf, routable, cellClass, stagedCount, channelRowLabel, cmColumns, inputBands, outputHeading, startsRun, stickyGrid, inputStarts,
           cmBodyRows, cmBodyCols, trackStarts, visibleSlice } from "./channelMap";
  import { onDestroy } from "svelte";
  import type { Want } from "./channelMap";

  export let state:any = null;     // the "crosspoint" sync object

  let dialog:HTMLDialogElement;
  let isOpen = false;
  let devId = "";
  let dev:any = null;
  let wanted:{ [outputId:string]: Want[] } = {};
  let activeKey = "";
  let touched = false;
  let busy = false;
  let error = "";

  $: hit = (isOpen && devId) ? ((state?.devices || []).find((d:any) => d && d.id === devId) || null) : null;
  $: if(hit){ dev = hit; }
  $: cm = dev?.channelMap || null;
  $: outputs = (cm?.outputs || []) as any[];
  // The colour follows the input's place in the device's list, as everywhere.
  $: inputs = ((cm?.inputs || []) as any[]).map((inp, k) => ({ ...inp, k })).filter((inp) => (inp.channels || []).length > 0);
  $: active = Object.fromEntries(outputs.map((o) => [o.id, wantsOf(o)])) as { [id:string]: Want[] };
  function syncWanted(a:{ [id:string]: Want[] }){
    const k = JSON.stringify(a);
    if(k === activeKey) return;
    activeKey = k;
    if(!touched) wanted = JSON.parse(k);
  }
  $: syncWanted(active);
  $: staged = outputs.reduce((n, o) => n + stagedCount(wanted[o.id] || [], active[o.id] || []), 0);
  $: summary = describe(outputs, inputs);
  $: starts = inputStarts(inputs, 2);

  // The part of the grid in view, in px from its top left corner, and the
  // laid-out tracks; from them the rows and columns to render crosspoints in.
  let scroller:HTMLDivElement;
  let grid:HTMLDivElement;
  let rowStarts:number[] = [], rowSizes:number[] = [], colStarts:number[] = [], colSizes:number[] = [];
  let view = { top: 0, left: 0, h: 0, w: 0 };
  const EXTRA = 8;
  $: body = cmBodyRows(outputs);
  $: cols = cmBodyCols(inputs, 2);
  $: rSlice = visibleSlice(body.rows, (r) => r.gridRow, rowStarts, rowSizes, view.top, view.top + view.h, EXTRA);
  $: cSlice = visibleSlice(cols, (k) => k.gridCol, colStarts, colSizes, view.left, view.left + view.w, EXTRA);
  $: visRows = body.rows.slice(rSlice[0], rSlice[1] + 1);
  $: visCols = cols.slice(cSlice[0], cSlice[1] + 1);

  const px = (v:string) => v.split(" ").map((x) => parseFloat(x) || 0);
  // From the scroll offsets and the box's padding (the grid is its only
  // child), not from screen rectangles: those shrink with the window's
  // opening zoom, and a scroll during it would render the wrong part.
  function measureView(){
    if(!scroller || !grid) return;
    const cs = getComputedStyle(scroller);
    view = { top: scroller.scrollTop - (parseFloat(cs.paddingTop) || 0), left: scroller.scrollLeft - (parseFloat(cs.paddingLeft) || 0),
             h: scroller.clientHeight, w: scroller.clientWidth };
  }
  function measure(){
    if(!grid) return;
    const cs = getComputedStyle(grid);
    rowSizes = px(cs.gridTemplateRows); colSizes = px(cs.gridTemplateColumns);
    rowStarts = trackStarts(rowSizes, parseFloat(cs.rowGap) || 0);
    colStarts = trackStarts(colSizes, parseFloat(cs.columnGap) || 0);
    measureView();
  }
  let frame = 0;
  function onScroll(){
    if(frame) return;
    frame = requestAnimationFrame(() => { frame = 0; measureView(); });
  }
  // Measure again whenever the grid or the scroll box changes size.
  function sized(node:HTMLElement){
    const ro = new ResizeObserver(() => measure());
    ro.observe(node);
    return { destroy(){ ro.disconnect(); } };
  }
  onDestroy(() => { if(frame) cancelAnimationFrame(frame); });

  export function open(id:string){
    devId = id;
    dev = (state?.devices || []).find((d:any) => d && d.id === id) || null;
    activeKey = ""; touched = false; busy = false; error = "";
    isOpen = true;
    dialog.showModal();
  }
  function onClose(){ isOpen = false; devId = ""; }

  function count(list:any[], kinds:{ [k:string]: [string, string] }){
    const parts:string[] = [];
    for(const k of Object.keys(kinds)){
      const n = list.filter((x) => x.kind === k).length;
      if(n > 0) parts.push(n + " " + (n === 1 ? kinds[k][0] : kinds[k][1]));
    }
    return parts.join(", ");
  }
  function describe(outs:any[], ins:any[]){
    const o = count(outs, { sender: ["sender", "senders"], source: ["source", "sources"], local: ["local output", "local outputs"] });
    const i = count(ins, { receiver: ["receiver", "receivers"], source: ["source", "sources"], local: ["local input", "local inputs"] });
    return "IS-08 · " + outs.length + (outs.length === 1 ? " output" : " outputs") + (o ? " (" + o + ")" : "") +
      " · " + ins.length + (ins.length === 1 ? " input" : " inputs") + (i ? " (" + i + ")" : "");
  }
  // The heading over each run of outputs says what they are.
  function kindText(o:any){ return o.channels.length + " ch"; }
  function inputTip(inp:any){
    return inp.name + (inp.deviceName ? "\nOn the device: " + inp.deviceName : "") + "\n" + inp.channels.length + " ch" +
      (inp.kind === "local" ? ", local input" : "") + (inp.blockSize > 1 ? ", routes in blocks of " + inp.blockSize : "") +
      (inp.reordering ? "" : ", keeps channel order");
  }

  function pick(out:any, row:number, inputId:string, ch:number){
    if(!routable(out, inputId) || busy) return;
    const list = (wanted[out.id] || []).slice();
    const w = list[row];
    list[row] = (w && w.input === inputId && w.channel === ch) ? { input: null, channel: null } : { input: inputId, channel: ch };
    wanted = { ...wanted, [out.id]: list };
    touched = true;
    error = "";
  }
  function reset(){ touched = false; activeKey = ""; error = ""; syncWanted(active); }
  function reread(){
    ServerConnector.post("channelMapRead", { id: devId }).catch((e:any)=>{ error = e?.message || "Re-read failed."; });
  }
  function take(){
    if(staged === 0) return;
    const changes:{ [id:string]: Want[] } = {};
    for(const o of outputs){
      if(stagedCount(wanted[o.id] || [], active[o.id] || []) > 0) changes[o.id] = wanted[o.id];
    }
    busy = true; error = "";
    ServerConnector.post("channelMapTake", { id: devId, outputs: changes }).then(()=>{
      // The device's map comes back through the state (read again after
      // the activation) and replaces what was staged.
      touched = false; activeKey = "";
    }).catch((e:any)=>{
      error = e?.message || "The device did not take the Channel Map.";
    }).finally(()=>{ busy = false; });
  }
  function time(ms:number){ return ms ? new Date(ms).toLocaleTimeString() : ""; }
</script>

<dialog bind:this={dialog} class="modal" on:close={onClose}>
  <div class="modal-box cmw-box">
    <form method="dialog">
      <button class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2">✕</button>
    </form>
    {#if dev && cm}
      <div class="cmw-head">
        <h3>Channel Map · {dev.displayLabelShort || dev.displayLabel || dev.alias || dev.name}</h3>
        {#if cm.readAt}<span class="cmw-time">read {time(cm.readAt)}</span>{/if}
      </div>
      <div class="cmw-sub">{summary}</div>
      {#if cm.error}<div class="sd-error cmw-msg">{cm.error}{outputs.length > 0 ? " — showing the last map read." : ""}</div>{/if}
      {#if (cm.sharedWith || []).length > 0}<div class="sd-note cmw-msg">The same Channel Mapping API also serves {cm.sharedWith.join(", ")}.</div>{/if}

      {#if outputs.length > 0 && inputs.length > 0}
        <div class="cmw-scroll" bind:this={scroller} on:scroll={onScroll} use:sized>
          <div class="cmw-grid" bind:this={grid} use:stickyGrid={2} use:sized
               style={"grid-template-columns: " + cmColumns("auto auto", inputs) + "; grid-template-rows: " + body.template}>
            <!-- Signal flow as in the Crosspoint: sources (inputs) across the
                 top, destinations (outputs) down the left. -->
            <span class="cmw-corner" style="grid-column: 1 / span 2; grid-row: 1 / span 3"><span class="cmw-axis cmw-axis-in">Inputs <b>→</b></span><span class="cmw-axis cmw-axis-out">Outputs <b>→</b></span></span>
            <span class="cmw-headbg" style="grid-column: 1 / -1; grid-row: 1 / span 3"></span>
            {#each inputBands(inputs, 2) as b}
              <span class="cmw-band" class:cmw-band-net={b.net} class:cmw-gap={b.gap} style={"grid-row: 1; grid-column: " + b.col + " / span " + b.span}
                    use:OverlayMenuService.tooltip data-tooltip={b.tip}><span>{b.label}</span></span>
            {/each}
            {#each inputs as inp, ii}
              <span class="cmw-in" class:cmw-in-local={inp.kind === "local"} class:cmw-gap={startsRun(inputs, ii)} style={"grid-row: 2; top: var(--t1); grid-column: " + starts[ii] + " / span " + inp.channels.length + "; --c:" + cmColor(inp.k)}
                    use:OverlayMenuService.tooltip data-tooltip={inputTip(inp)}><span>{inp.name}</span></span>
            {/each}
            {#each inputs as inp, ii}
              {#each inp.channels as label, c}
                <span class="cmw-num" class:cmw-gap={c === 0 && startsRun(inputs, ii)} style={"grid-row: 3; top: var(--t2); grid-column: " + (starts[ii] + c)} use:OverlayMenuService.tooltip data-tooltip={label || ""}>{c + 1}</span>
              {/each}
            {/each}
            {#each outputs as o, oi (o.id)}
              {@const head = outputHeading(outputs, oi)}
              {#if head}
                <span class="cmw-oband" class:cmw-band-net={head.net} style={"grid-row: " + body.heads[oi]}><span use:OverlayMenuService.tooltip data-tooltip={head.tip}>{head.label}</span></span>
              {/if}
              <span class="cmw-sep" style={"grid-row: " + body.seps[oi]}></span>
              {#if o.channels.length > 0}
                <span class="cmw-out" style={"grid-column: 1; grid-row: " + body.starts[oi] + " / span " + o.channels.length}
                      use:OverlayMenuService.tooltip data-tooltip={o.name + (o.deviceName ? "\nOn the device: " + o.deviceName : "") + (o.mayMute ? "" : "\nNo silent channels")}><span class="cmw-out-name">{o.name}<small>{kindText(o)}</small></span></span>
              {/if}
              {#each o.channels as och, row}
                <span class="cmw-ch" style={"left: var(--l1); grid-column: 2; grid-row: " + (body.starts[oi] + row)} use:OverlayMenuService.tooltip data-tooltip={och.label || ""}>{channelRowLabel(och.label, row)}</span>
              {/each}
            {/each}
            <!-- The crosspoints near the view only (see visibleSlice). -->
            {#each visRows as r (r.gridRow)}
              {#each visCols as k (k.gridCol)}
                <button class={cellClass(r.o, wanted[r.o.id]?.[r.row], active[r.o.id]?.[r.row], k.inp.id, k.c + 1) + (k.gap ? " cmw-gap" : "")}
                        style={"grid-row: " + r.gridRow + "; grid-column: " + k.gridCol + "; --c:" + cmColor(k.inp.k)}
                        disabled={!routable(r.o, k.inp.id)} aria-label={r.o.name + " channel " + (r.row + 1) + " from " + k.inp.name + " " + (k.c + 1)}
                        on:click={()=>pick(r.o, r.row, k.inp.id, k.c + 1)}></button>
              {/each}
            {/each}
          </div>
        </div>
        <div class="sd-cm-foot">
          {#if staged > 0}<span class="sd-cm-staged">{staged} {staged === 1 ? "change" : "changes"} staged</span>{:else}<span class="sd-cm-staged sd-cm-none">No changes</span>{/if}
          <button class="btn btn-sm" on:click={reread} use:OverlayMenuService.tooltip data-tooltip="Read the device's Channel Map again (IS-08 sends no notifications)">Re-read</button>
          <button class="btn btn-sm" on:click={reset} disabled={staged === 0}>Reset</button>
          <button class="btn btn-sm sd-take" on:click={take} disabled={staged === 0 || busy}>{busy ? "Taking…" : "Take"}</button>
        </div>
        {#if error}<div class="sd-error">{error}</div>{/if}
      {:else}
        {#if !cm.error}<div class="sd-note">The device lists no {outputs.length === 0 ? "outputs" : "inputs"}.</div>{/if}
        <div class="sd-cm-foot"><span class="sd-cm-staged sd-cm-none"></span><button class="btn btn-sm" on:click={reread}>Re-read</button></div>
      {/if}
    {:else if dev}
      <h3 class="font-bold text-lg">Channel Map</h3>
      <div class="sd-note">This device has no Channel Map (any more).</div>
    {/if}
  </div>
</dialog>
