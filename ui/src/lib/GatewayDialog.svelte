<script lang="ts">
    // The window of one gateway (Setup > NMOS Gateways > Edit / + NMOS Gateway): where
    // its Node registers, the port it is served on, and the address it
    // announces. Saved at once; the devices are edited in their own window.
    import { tick } from "svelte";
    import { saveGateway, deleteGateway } from "./gateway";
    import type { Gateway } from "./gateway";

    let dialog: HTMLDialogElement;
    let nameInput: HTMLInputElement;
    let id = "";
    let name = "";
    let enabled = true;
    let registryHost = "";
    let registryPort: number | string = "";
    let port: number | string = "";
    let advertise = "";
    let detected = "";
    let devices = 0;
    let busy = false;
    let error = "";

    export async function open(g: Gateway | null, freePort = 18200){
        id = g?.id || "";
        name = g?.name || "";
        enabled = g ? g.enabled : true;
        registryHost = g?.registry.host || "";
        registryPort = g?.registry.port || "";
        port = g?.port || freePort;
        advertise = g?.advertise || "";
        detected = g?.host || "";
        devices = g?.devices.length || 0;
        busy = false;
        error = "";
        dialog.showModal();
        await tick();
        nameInput.focus();
    }

    async function save(){
        error = "";
        if(!name.trim()){ error = "Give the gateway a name."; return; }
        busy = true;
        try{
            await saveGateway({ id: id || undefined, name: name.trim(), enabled, registryHost: registryHost.trim(), registryPort, port, advertise: advertise.trim() });
            dialog.close();
        }catch(e: any){
            error = e.message;
        }
        busy = false;
    }

    async function remove(){
        const what = devices > 0 ? " Its Node and " + devices + (devices === 1 ? " device" : " devices") + " disappear from that registry." : "";
        if(!window.confirm("Delete the NMOS gateway \"" + name + "\"?" + what)) return;
        busy = true;
        try{
            await deleteGateway(id);
            dialog.close();
        }catch(e: any){
            error = e.message;
        }
        busy = false;
    }
</script>

<!-- svelte-ignore a11y-click-events-have-key-events a11y-no-noninteractive-element-interactions -->
<dialog bind:this={dialog} class="modal gw-dialog" on:click={(e)=>{ if(e.target === dialog){ dialog.close(); } }}>
  <div class="modal-box gw-box">
    <form method="dialog"><button class="btn btn-sm btn-circle btn-ghost gw-close" aria-label="Close">✕</button></form>
    <h3 class="gw-title">{id ? "NMOS Gateway" : "New NMOS Gateway"}</h3>
    <div class="gw-sub">Registers one Node with its devices at another registry.</div>

    <div class="gw-fields">
      <label class="gw-field">
        <span>Name</span>
        <input bind:this={nameInput} bind:value={name} type="text" class="input input-bordered input-sm" placeholder="e.g. Studio B" />
      </label>
      <label class="gw-field gw-field-toggle">
        <span>On</span>
        <input bind:checked={enabled} type="checkbox" class="toggle" aria-label="NMOS gateway on" />
      </label>
      <label class="gw-field">
        <span>Registry IP / host</span>
        <input bind:value={registryHost} type="text" class="input input-bordered input-sm" placeholder="e.g. 10.0.20.5" />
      </label>
      <label class="gw-field">
        <span>Registry port</span>
        <input bind:value={registryPort} type="number" min="1" max="65535" class="input input-bordered input-sm" placeholder="e.g. 8010" />
      </label>
      <label class="gw-field">
        <span>Port of its own (Node API)</span>
        <input bind:value={port} type="number" min="1" max="65535" class="input input-bordered input-sm" />
      </label>
      <label class="gw-field">
        <span>Announced address</span>
        <input bind:value={advertise} type="text" class="input input-bordered input-sm" placeholder={"automatic" + (detected ? ": " + detected : "")} />
      </label>
    </div>
    <div class="gw-note">The registry's Registration API, entered by hand: DNS-SD would find our own registry.
      In Docker, publish this port too (<code>-p {port || "…"}:{port || "…"}</code>) and set the announced address to the
      host's, unless the container runs with the host's network.</div>
    {#if error}<div class="gw-error">{error}</div>{/if}

    <div class="gw-foot">
      {#if id}<button class="btn btn-sm btn-ghost gw-danger" disabled={busy} on:click={remove}>Delete gateway</button>{/if}
      <span class="gw-gap"></span>
      <button class="btn btn-sm" on:click={()=>dialog.close()}>Cancel</button>
      <button class="btn btn-sm btn-primary" disabled={busy} on:click={save}>Save</button>
    </div>
  </div>
</dialog>
