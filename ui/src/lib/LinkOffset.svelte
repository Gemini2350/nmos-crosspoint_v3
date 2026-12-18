<script lang="ts">
  // Link offset of a receiver (IS-05 ext_link_offset_delay), under the name in
  // its window's Stream tab: the delay it plays the stream out with. Only
  // there when the device lists the parameter. Read when the window opens,
  // when the receiver is connected or switched, and after setting it: IS-05
  // sends no notifications. Typed in ms, sent in whole microseconds.
  import { onDestroy } from "svelte";
  import ServerConnector from "./ServerConnector/ServerConnectorService";
  import OverlayMenuService from "./OverlayMenu/OverlayMenuService";
  import { offsetText, parseOffset, sameOffset } from "./linkOffset";
  import type { OffsetInfo, OffsetValue } from "./linkOffset";

  export let flow:any;

  let info:OffsetInfo | null = null;
  let value = "", touched = false, busy = false, error = "";
  let key = "", forId = "", alive = true;
  onDestroy(()=>{ alive = false; });

  $: id = flow?.id || "";
  $: watch(id, id + "|" + !!flow?.available + "|" + !!flow?.active + "|" + (flow?.connectedSenderId || ""));
  $: now = info ? (info.connected ? info.running : info.staged) : [];
  $: shown = fieldOf(now);
  $: if(!touched){ value = shown; }
  $: typed = parseOffset(value);
  $: canApply = !busy && !!flow?.available && typed !== null && !sameOffset(now, typed);
  $: range = !info ? "" : info.values ? info.values.map(offsetText).join(", ")
      : info.min !== null && info.max !== null ? offsetText(info.min).replace(" ms", "") + " – " + offsetText(info.max)
      : info.min !== null ? "from " + offsetText(info.min) : info.max !== null ? "up to " + offsetText(info.max) : "";

  // On auto, the running delay is the one the device chose.
  $: chosen = !!info && sameOffset(info.staged, "auto") && !sameOffset(info.running, "auto");
  $: isAuto = !!info && sameOffset(info.staged, "auto");

  function fieldOf(list:(OffsetValue | null)[]){
    const v = list.find((x) => x !== null);
    return v === undefined || v === null || !sameOffset(list, v) ? "" : offsetText(v).replace(" ms", "");
  }
  function listText(list:(OffsetValue | null)[]){
    if(list.length === 0 || list.every((v) => v === null)) return "not set";
    if(sameOffset(list, list[0])) return offsetText(list[0] as OffsetValue);
    return list.map((v, i) => "leg " + (i + 1) + " " + (v === null ? "not set" : offsetText(v))).join(", ");
  }
  function watch(newId:string, k:string){
    if(k === key) return;
    key = k;
    if(newId !== forId){ forId = newId; info = null; touched = false; error = ""; busy = false; value = ""; }
    if(!newId || !flow?.available) return;
    ServerConnector.get("linkOffset/" + newId).then((r:any)=>{
      if(alive && key === k && !busy){ info = (r && r.data && r.data.supported) ? r.data : null; }
    }).catch(()=>{});
  }
  function apply(v:OffsetValue | null){
    if(v === null || busy) return;
    const at = forId;
    busy = true; error = "";
    ServerConnector.post("linkOffset", { id: at, value: v }).then((r:any)=>{
      if(!alive || forId !== at) return;
      const d = r?.data || {};
      if(d.info && d.info.supported){ info = d.info; }
      if(d.ok === false){ error = d.message || "The device did not take the link offset."; }
      else{ touched = false; }
    }).catch((e:any)=>{
      if(alive && forId === at){ error = e?.message || "The link offset was not set."; }
    }).finally(()=>{ if(alive && forId === at){ busy = false; } });
  }
  function onKey(e:KeyboardEvent){ if(e.key === "Enter"){ e.preventDefault(); if(canApply){ apply(typed); } } }
</script>

{#if info}
  <div class="sd-name sd-offset">
    <span class="sd-h">Link offset</span>
    <div class="sd-name-row">
      <input type="text" bind:value on:input={()=>{ touched = true; error = ""; }} on:keydown={onKey} spellcheck="false" aria-label="Link offset in milliseconds" />
      <span class="sd-unit">ms</span>
      <button class="btn btn-sm btn-primary" disabled={!canApply} on:click={()=>apply(typed)}
              use:OverlayMenuService.tooltip data-tooltip={info.connected ? "Sent to the device (IS-05), which activates the connection again: the stream may drop for a moment" : "Staged on the device (IS-05) for the next connection"}>{busy ? "Applying…" : "Apply"}</button>
    </div>
    <div class="sd-name-facts">
      {#if info.connected}<span>Running with: <b>{listText(info.running)}</b>{chosen ? " (auto)" : ""}</span>{:else}<span>For the next connection: <b>{listText(info.staged)}</b></span>{/if}
      {#if range}<span>Takes: <b>{range}</b></span>{/if}
      {#if !info.values || info.values.includes("auto")}
        <button disabled={busy || isAuto} on:click={()=>apply("auto")}>Set to auto (shortest possible)</button>
      {/if}
    </div>
    {#if touched && value.trim() && typed === null}<div class="sd-error">A delay in milliseconds, e.g. 3 or 1.25, or auto.</div>{/if}
    {#if error}<div class="sd-error">{error}</div>{/if}
  </div>
{/if}
