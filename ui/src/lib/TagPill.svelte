<script lang="ts">
    // IS-13 user tags on the Details page: a small tag mark with their
    // number; the tags themselves show on hover. The server wrote the text
    // (annotationNotes.ts, tagText); this only renders.
    import { Icon, Tag } from "svelte-hero-icons";
    import OverlayMenuService from "./OverlayMenu/OverlayMenuService";
    export let notes: any;
</script>

{#if notes && notes.tags && notes.tags.length > 0}
  <span class="det-tags" use:OverlayMenuService.tooltip data-tooltip={notes.tagText}
        aria-label={notes.tags.length + (notes.tags.length === 1 ? " tag" : " tags")}><Icon src={Tag}></Icon>{notes.tags.length}</span>
{/if}
