<script lang="ts">
  // Name of a sender or receiver, at the top of its window's Stream tab. One
  // Save: on the device where it offers IS-13, else an alias here (the
  // RenameDialog of the Details page offers both). It follows the crosspoint
  // state until something is typed.
  import OverlayMenuService from "./OverlayMenu/OverlayMenuService";
  import { saveAlias, annotateName } from "./rename";

  export let flow:any;

  let value = "", forId = "", touched = false, busy = false, error = "";
  $: name = flow?.name || "";
  $: shown = flow?.alias || name;
  $: hasAlias = !!flow?.alias && flow.alias !== name;
  $: sync(flow?.id || "", shown);
  $: typed = value.trim();
  // With IS-13 an alias already shown can be saved too: it becomes the name
  // on the device. Without, only something new.
  $: canSave = !busy && !!flow && (flow.annotatable ? (!!typed && (typed !== name || hasAlias)) : typed !== shown);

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
  function save(){
    if(!canSave) return;
    // Back to the NMOS name: that is only the alias going.
    if(flow.annotatable && typed !== name){ run(annotateName(flow.id, typed)); }
    else{ run(saveAlias(flow.id, name, value)); }
  }
  function removeAlias(){ touched = false; run(saveAlias(flow.id, name, "")); }
  function resetOnDevice(){ touched = false; run(annotateName(flow.id, null)); }
  function key(e:KeyboardEvent){ if(e.key === "Enter"){ e.preventDefault(); save(); } }
</script>

<div class="sd-name">
  <span class="sd-h">Name</span>
  <div class="sd-name-row">
    <input type="text" bind:value on:input={()=>{ touched = true; }} on:keydown={key} placeholder={name} spellcheck="false" aria-label="Name" />
    <button class="btn btn-sm btn-primary" disabled={!canSave} on:click={save}
            use:OverlayMenuService.tooltip data-tooltip={flow.annotatable ? "Renamed on the device itself, every controller sees it" : "Shown only in this crosspoint, the device keeps its name"}>{flow.annotatable ? "Save to device (IS-13)" : "Save alias"}</button>
  </div>
  <div class="sd-name-facts">
    <span>NMOS name: <b>{name || "—"}</b></span>
    {#if hasAlias}<button disabled={busy} on:click={removeAlias}>Remove alias</button>{/if}
    {#if flow.annotatable}<button disabled={busy} on:click={resetOnDevice}>Reset on device</button>{/if}
  </div>
  {#if error}<div class="sd-error">{error}</div>{/if}
</div>
