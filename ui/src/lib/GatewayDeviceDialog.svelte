<script lang="ts">
    // The window of one gateway device: its name over there, its gateway, and
    // its senders -- the name each has over there, its original here, and how
    // its mirror is doing. Opened from the Details selection (new device, or
    // senders added to one) and from Setup > NMOS Gateways. Saved at once.
    import { tick } from "svelte";
    import { Icon, ChevronUp, ChevronDown, XMark } from "svelte-hero-icons";
    import { saveGatewayDevice, deleteGatewayDevice, gatewayLine, MIRROR_STATE, mirrorTone } from "./gateway";
    import type { Gateway, GatewayDevice } from "./gateway";

    export let gateways: Gateway[] = [];
    export let names: { [uuid: string]: string } = {};

    let dialog: HTMLDialogElement;
    let nameInput: HTMLInputElement;
    let id = "";
    let name = "";
    let gatewayId = "";
    let rows: { origin: string, label: string }[] = [];
    let busy = false;
    let error = "";

    $: gw = gateways.find((g) => g.id === gatewayId) || null;
    $: saved = gw?.devices.find((d) => d.id === id) || null;
    $: line = gw ? gatewayLine(gw) : null;
    const senderPart = (origin: string) => { const n = names[origin] || ""; const i = n.lastIndexOf(" / "); return i >= 0 ? n.slice(i + 3) : n; };
    function stateOf(origin: string): string {
        const s = saved?.senders.find((x) => x.origin === origin);
        return s ? s.state : "new";
    }

    /** An existing device (with `add` appended), or a new one of `add`. */
    export async function open(device: GatewayDevice | null, gateway: string, add: string[] = []){
        id = device?.id || "";
        name = device?.name || "";
        gatewayId = gateway || gateways[0]?.id || "";
        const have = new Set((device?.senders || []).map((s) => s.origin));
        rows = (device?.senders || []).map((s) => ({ origin: s.origin, label: s.label }))
            .concat(add.filter((o) => !have.has(o)).map((o) => ({ origin: o, label: "" })));
        busy = false;
        error = "";
        dialog.showModal();
        await tick();
        if(!id){ nameInput?.focus(); }
    }

    function move(i: number, by: number){
        const j = i + by;
        if(j < 0 || j >= rows.length) return;
        const next = rows.slice();
        [next[i], next[j]] = [next[j], next[i]];
        rows = next;
    }
    function drop(i: number){ rows = rows.filter((_, k) => k !== i); }

    async function save(){
        error = "";
        if(!gatewayId){ error = "Add an NMOS gateway on the Setup page first."; return; }
        if(!name.trim()){ error = "Give the device a name."; return; }
        busy = true;
        try{
            await saveGatewayDevice({ id: id || undefined, gatewayId, name: name.trim(), senders: rows.map((r) => ({ origin: r.origin, label: r.label.trim() })) });
            dialog.close();
        }catch(e: any){
            error = e.message;
        }
        busy = false;
    }

    async function remove(){
        if(!window.confirm("Delete the device \"" + name + "\"? Its senders disappear from the registry of " + (gw?.name || "its gateway") + ".")) return;
        busy = true;
        try{
            await deleteGatewayDevice(id);
            dialog.close();
        }catch(e: any){
            error = e.message;
        }
        busy = false;
    }
</script>

<!-- svelte-ignore a11y-click-events-have-key-events a11y-no-noninteractive-element-interactions -->
<dialog bind:this={dialog} class="modal gw-dialog" on:click={(e)=>{ if(e.target === dialog){ dialog.close(); } }}>
  <div class="modal-box gw-box gw-box-wide">
    <form method="dialog"><button class="btn btn-sm btn-circle btn-ghost gw-close" aria-label="Close">✕</button></form>
    <h3 class="gw-title">{id ? (name || "Device") : "New device"}</h3>
    <div class="gw-sub">
      {#if gw}{"Device on NMOS gateway " + gw.name + " · " + rows.length + (rows.length === 1 ? " sender" : " senders") + (line ? " · " + line.text : "")}{:else}No NMOS gateway yet: add one on the Setup page, under NMOS Gateways.{/if}
    </div>

    <div class="gw-fields">
      <label class="gw-field">
        <span>Device name over there</span>
        <input bind:this={nameInput} bind:value={name} type="text" class="input input-bordered input-sm" placeholder="e.g. Stage" />
      </label>
      <label class="gw-field">
        <span>NMOS Gateway</span>
        <select bind:value={gatewayId} class="select select-bordered select-sm" disabled={gateways.length === 0}>
          {#each gateways as g (g.id)}<option value={g.id}>{g.name} → {g.registry.host}:{g.registry.port}</option>{/each}
        </select>
      </label>
    </div>

    {#if rows.length === 0}
      <div class="gw-note">No senders yet. On the Details page, <em>Select</em> senders and add them to this device.</div>
    {:else}
      <div class="gw-list">
        <span></span><span class="gw-h">Sender over there</span><span class="gw-h">Original here</span><span class="gw-h">State</span><span></span>
        {#each rows as r, i (r.origin)}
          {@const st = stateOf(r.origin)}
          <span class="gw-order">
            <button class="btn btn-ghost btn-xs" disabled={i === 0} on:click={()=>move(i, -1)} aria-label="Move up"><Icon src={ChevronUp} size="14" /></button>
            <button class="btn btn-ghost btn-xs" disabled={i === rows.length - 1} on:click={()=>move(i, 1)} aria-label="Move down"><Icon src={ChevronDown} size="14" /></button>
          </span>
          <input bind:value={r.label} type="text" class="input input-bordered input-sm" placeholder={senderPart(r.origin) || "Sender"} aria-label="Name over there" />
          <span class="gw-orig">{names[r.origin] || r.origin}</span>
          <span class="gw-state"><i class={"gw-dot gw-dot-" + (st === "new" ? "off" : mirrorTone(st))}></i>{st === "new" ? "new – mirrored once saved" : (MIRROR_STATE[st] || st)}</span>
          <button class="btn btn-ghost btn-xs gw-x" on:click={()=>drop(i)} aria-label="Remove from device" title="Remove from device"><Icon src={XMark} size="14" /></button>
        {/each}
      </div>
    {/if}
    <div class="gw-note">Over there the senders can be connected, not switched or re-addressed: they follow their originals here
      (format, multicast, on/off). Add senders on the Details page with <em>Select</em>.</div>
    {#if error}<div class="gw-error">{error}</div>{/if}

    <div class="gw-foot">
      {#if id}<button class="btn btn-sm btn-ghost gw-danger" disabled={busy} on:click={remove}>Delete device</button>{/if}
      <span class="gw-gap"></span>
      <button class="btn btn-sm" on:click={()=>dialog.close()}>Cancel</button>
      <button class="btn btn-sm btn-primary" disabled={busy || gateways.length === 0} on:click={save}>Save</button>
    </div>
  </div>
</dialog>
