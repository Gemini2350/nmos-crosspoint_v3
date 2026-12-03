<script lang="ts">
  // Name of a sender or receiver, at the top of its window's Stream tab:
  // the same two ways as the RenameDialog (an alias here, or with IS-13 the
  // name on the device), in two lines. It follows the crosspoint state
  // until something is typed.
  import OverlayMenuService from "./OverlayMenu/OverlayMenuService";
  import { saveAlias, annotateName } from "./rename";

  export let flow:any;

  let value = "", forId = "", touched = false, busy = false, error = "";
  $: name = flow?.name || "";
  $: shown = flow?.alias || name;
  $: hasAlias = !!flow?.alias && flow.alias !== name;
  $: sync(flow?.id || "", shown);
  $: changed = value.trim() !== shown;

  function sync(id:string, s:string){
    if(id !== forId){ forId = id; touched = false; error = ""; busy = false; }
    if(!touched){ value = s; }
  }
  function run(p:Promise<any>){
    busy = true; error = "";
    p.then(()=>{ touched = false; })
     .catch((e:any)=>{ error = (e && e.message) ? e.message : "The name was not saved."; })
     .finally(()=>{ busy = false; });
  }
  function save(){ run(saveAlias(flow.id, name, value)); }
  function removeAlias(){ touched = false; run(saveAlias(flow.id, name, "")); }
  function annotate(reset:boolean){
    const label = reset ? null : value.trim();
    if(!reset && !label){ error = "Type a name first, or reset the name on the device."; return; }
    run(annotateName(flow.id, label));
  }
  function key(e:KeyboardEvent){ if(e.key === "Enter" && changed && !busy){ e.preventDefault(); save(); } }
</script>

<div class="sd-name">
  <span class="sd-h">Name</span>
  <div class="sd-name-row">
    <input type="text" bind:value on:input={()=>{ touched = true; }} on:keydown={key} placeholder={name} spellcheck="false" aria-label="Name" />
    <button class="btn btn-sm" class:btn-primary={!flow.annotatable} disabled={!changed || busy} on:click={save}
            use:OverlayMenuService.tooltip data-tooltip="Shown only in this crosspoint, the device keeps its name">Save alias</button>
    {#if flow.annotatable}
      <button class="btn btn-sm btn-primary" disabled={busy || !value.trim() || value.trim() === name} on:click={()=>annotate(false)}
              use:OverlayMenuService.tooltip data-tooltip="Renamed on the device itself (IS-13), every controller sees it">Save to device</button>
    {/if}
  </div>
  <div class="sd-name-facts">
    <span>NMOS name: <b>{name || "—"}</b></span>
    {#if hasAlias}<button disabled={busy} on:click={removeAlias}>Remove alias</button>{/if}
    {#if flow.annotatable}<button disabled={busy} on:click={()=>annotate(true)}>Reset on device</button>{/if}
  </div>
  {#if error}<div class="sd-error">{error}</div>{/if}
</div>
