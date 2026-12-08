<script lang="ts">
    // IS-13 description and user tags, the line under a name on the Details
    // page. The server computed them (annotationNotes.ts); this only renders.
    export let notes: any;
    export let cls = "";
</script>

<div class={"det-notes " + cls}>
  {#if notes.shown}<span class="det-notes-desc">{notes.shown}</span>{/if}
  {#each notes.tags as t}
    <span class="notes-tag"><span class="notes-tag-k">{t.name}</span>{#if t.value}<span class="notes-tag-v">{t.value}</span>{/if}</span>
  {/each}
</div>
