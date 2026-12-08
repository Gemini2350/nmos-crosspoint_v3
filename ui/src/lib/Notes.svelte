<script lang="ts">
    // IS-13 description, the line under a name on the Details page. The
    // user tags show on hover of the tag mark beside the name (TagPill).
    // The server computed both (annotationNotes.ts); this only renders.
    export let notes: any;
    export let cls = "";
</script>

{#if notes && notes.shown}
  <div class={"det-notes " + cls}><span class="det-notes-desc">{notes.shown}</span></div>
{/if}
