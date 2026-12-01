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
