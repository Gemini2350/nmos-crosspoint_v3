<script lang="ts">
    import { onMount } from "svelte";
    import OverlayMenuService from "./OverlayMenuService";

let menuList:any[]= [];
onMount(async()=>{

    OverlayMenuService.tooltipObservable.subscribe((data)=>{
        tooltip = data;
    });

    OverlayMenuService.menuObservable.subscribe((list)=>{
        menuList = list;
        menuList.forEach((menu:any)=>{
            
            let height = menu.entry.length * 36;
            let width = 160 + 32;
            
            menu["uipos"] = menu.pos;
                if(menu.pos.y + height > window.innerHeight){
                    menu["uipos"].y -= height;
                }
                if(menu.pos.x + width > window.innerWidth){
                    menu["uipos"].x -= width;
                }

        })
    })
    document.addEventListener('click', outsideClick);
    document.addEventListener("dragover", (event) => {
        // TODO Fix for Table ??? wrong position
        event.preventDefault();
    });


})

function outsideClick(event:any){
    OverlayMenuService.closeAll();
}

function closeAll(){
    OverlayMenuService.closeAll()
}


// The tooltip goes into the browser's top layer (Popover API): a window opened
// with showModal() is there too and covered every tooltip of its own buttons.
// What was shown last is on top, so it is shown anew with every text. It is
// moved back in where it would stick out at the right or bottom edge. Without
// the API (old browser) it stays a plain element, as before.
function onTop(node:HTMLElement, data:any){
    const place = ()=>{
        const n = node as any;
        try{
            if(typeof n.showPopover === "function"){
                if(n.matches(":popover-open")){ n.hidePopover(); }
                n.showPopover();
            }
        }catch(e){}
        node.style.margin = "0";
        const r = node.getBoundingClientRect();
        const dx = Math.max(0, r.right - (window.innerWidth - 4)), dy = Math.max(0, r.bottom - (window.innerHeight - 4));
        if(dx > 0 || dy > 0){ node.style.margin = -Math.min(dy, r.top) + "px 0 0 " + -Math.min(dx, r.left) + "px"; }
    };
    place();
    return { update(){ requestAnimationFrame(()=>{ if(node.isConnected) place(); }); } };
}

let tooltip = {
    active:false,
    uipos:{y:0,x:0,mx:0,my:0},
    text:""
}




</script>


<div class="overlay-menu-container">
    {#each menuList as menu}
    <div class="overlay-menu" style="left:{menu.uipos.x}px; top:{menu.uipos.y}px">
        <ul class="">
            {#each menu.entry as entry}
                <li><a on:click={(e)=>{e.stopPropagation(); entry.callback(); closeAll(); return false;}}>{entry.label}</a></li>
            {/each}
          </ul>
    </div>
    {/each}
</div>

{#if tooltip.active}
<div class="overlay-tooltip" popover="manual" use:onTop={tooltip} style="left:{tooltip.uipos.x}px; top:{tooltip.uipos.y}px; transform:translate(-{tooltip.uipos.mx}%,-{tooltip.uipos.my}%);">
    <span>{tooltip.text}</span>
</div>
{/if}
  