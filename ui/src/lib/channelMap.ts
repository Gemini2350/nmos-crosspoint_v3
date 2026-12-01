// IS-08 Channel Map: one colour and one letter per input, in the order of
// the device's inputs, on the Details page and in the Crosspoint sender
// dialog alike.
export const CM_COLORS = ["#a78bfa", "#38bdf8", "#f59e0b", "#f472b6", "#34d399", "#fb923c", "#60a5fa", "#e879f9"];
export function cmTag(i: number): string { return i < 26 ? String.fromCharCode(65 + i) : "I" + (i + 1); }
export function cmColor(i: number): string { return CM_COLORS[i % CM_COLORS.length]; }

/** One output channel as staged: an input and its channel (1-based), or
 *  both null = unrouted (silent). */
export type Want = { input: string | null, channel: number | null };

/** An output's current map as Want rows. */
export function wantsOf(out: any): Want[] {
  return (out?.channels || []).map((c: any) => ({ input: c.input, channel: c.inputChannel }));
}

/** May this input feed the output (the device's routable_inputs)? */
export function routable(out: any, inputId: string): boolean {
  return !out?.routable || out.routable.includes(inputId);
}

/** Class of one crosspoint: routed now and staged (on), staged new (new),
 *  routed now but staged away (old), not routable (no). */
export function cellClass(out: any, w: Want | undefined, a: Want | undefined, inputId: string, ch: number): string {
  if (!routable(out, inputId)) return "sd-cell sd-cell-no";
  const isW = !!w && w.input === inputId && w.channel === ch;
  const isA = !!a && a.input === inputId && a.channel === ch;
  if (isW && isA) return "sd-cell sd-cell-on";
  if (isW) return "sd-cell sd-cell-new";
  if (isA) return "sd-cell sd-cell-old";
  return "sd-cell";
}

/** Rows that differ from the current map. */
export function stagedCount(wanted: Want[], active: Want[]): number {
  return wanted.filter((w, i) => active[i] && (w.input !== active[i].input || w.channel !== active[i].channel)).length;
}

/** "1 L", "2 R"; a label that only repeats the number ("Ch 1", "1") is
 *  left out, a long one belongs in the tooltip. */
export function channelRowLabel(label: string, i: number): string {
  const l = (label || "").trim();
  const plain = new RegExp("^(ch(annel)?\\s*)?0*" + (i + 1) + "$", "i").test(l);
  return l && !plain && l.length <= 6 ? (i + 1) + " " + l : "" + (i + 1);
}

/** As cellClass, seen from one input (the receiver dialog): an output
 *  channel that another input feeds is dotted -- taking it moves it here. */
export function cellClassFromInput(out: any, w: Want | undefined, a: Want | undefined, inputId: string, ch: number): string {
  const c = cellClass(out, w, a, inputId, ch);
  return (c === "sd-cell" && w && w.input !== null) ? "sd-cell sd-cell-other" : c;
}

// What an input or output is, from its IS-08 parent (server: is08.ts
// `kind`): fed by an NMOS receiver or sent by an NMOS sender (the network),
// tied to a source of the device, or neither (connectors, generators,
// players: physical / local). The server sorts each list by kind, so the
// kinds come in runs; each run gets a band over its columns or a heading
// over its rows, and a later run starts after a gap.
export const KIND_GROUPS: { [k: string]: { label: string, tip: string, net: boolean } } = {
  receiver: { label: "Receivers · Network", net: true,  tip: "Inputs fed by NMOS receivers: streams from the network" },
  sender:   { label: "Senders · Network",   net: true,  tip: "Outputs NMOS senders put on the network" },
  "source-in":  { label: "Sources",         net: false, tip: "Inputs that carry an NMOS source of the device, no receiver" },
  "source-out": { label: "Sources",         net: false, tip: "Outputs that feed an NMOS source no sender sends" },
  "local-in":   { label: "Physical / Local", net: false, tip: "Inputs of the device itself (connectors, generators, players), not from the network" },
  "local-out":  { label: "Physical / Local", net: false, tip: "Outputs of the device itself (connectors, headphones), not to the network" },
};
function groupOf(kind: string, side: "in" | "out") {
  return KIND_GROUPS[kind] || KIND_GROUPS[kind + "-" + side] || KIND_GROUPS["local-" + side];
}

/** Extra room before a later run of inputs (px). */
export const CM_GAP = 10;

/** True for an input that starts a run after the first. */
export function startsRun(list: any[], i: number): boolean {
  return i > 0 && list[i].kind !== list[i - 1].kind;
}

/** grid-template-columns: `lead` tracks, then 22px per input channel, the
 *  first channel of a later run wider by the gap. */
export function cmColumns(lead: string, inputs: any[]): string {
  return lead + " " + inputs.map((inp, i) => {
    const n = inp.channels.length;
    if (!startsRun(inputs, i) || n === 0) return "repeat(" + n + ", 22px)";
    return (22 + CM_GAP) + "px" + (n > 1 ? " repeat(" + (n - 1) + ", 22px)" : "");
  }).join(" ");
}

/** The bands over the inputs: grid column (1-based, after `lead` tracks)
 *  and span per run. */
export function inputBands(inputs: any[], lead: number): Array<{ label: string, tip: string, net: boolean, col: number, span: number, gap: boolean }> {
  const out: Array<{ label: string, tip: string, net: boolean, col: number, span: number, gap: boolean }> = [];
  let col = lead + 1;
  inputs.forEach((inp, i) => {
    const n = inp.channels.length;
    if (i === 0 || startsRun(inputs, i)) {
      const g = groupOf(inp.kind, "in");
      out.push({ label: g.label, tip: g.tip, net: g.net, col, span: 0, gap: i > 0 });
    }
    out[out.length - 1].span += n;
    col += n;
  });
  return out.filter((b) => b.span > 0);
}

/** The heading over an output that starts a run, or null. */
export function outputHeading(outputs: any[], i: number): { label: string, tip: string, net: boolean } | null {
  if (i !== 0 && !startsRun(outputs, i)) return null;
  return groupOf(outputs[i].kind, "out");
}
