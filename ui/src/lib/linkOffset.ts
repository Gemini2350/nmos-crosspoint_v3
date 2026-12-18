// The link offset of a receiver as its window shows it: milliseconds here,
// whole microseconds in IS-05 (ext_link_offset_delay), or "auto".
export type OffsetValue = number | "auto";
export interface OffsetInfo {
    supported: boolean;
    connected: boolean;
    running: (OffsetValue | null)[];
    staged: (OffsetValue | null)[];
    min: number | null;
    max: number | null;
    values: OffsetValue[] | null;
}

export function offsetText(v: OffsetValue): string {
    return v === "auto" ? "auto" : +(v / 1000).toFixed(3) + " ms";
}

/** What was typed, in µs: "3", "1.25", "1,25", "3 ms", "auto". null = no delay. */
export function parseOffset(text: string): OffsetValue | null {
    const t = ("" + text).trim().toLowerCase().replace(/\s*ms$/, "").replace(",", ".");
    if (t === "auto") return "auto";
    if (!/^(\d+(\.\d{1,3})?|\.\d{1,3})$/.test(t)) return null;
    return Math.round(parseFloat(t) * 1000);
}

/** Every leg has this value. */
export function sameOffset(list: (OffsetValue | null)[], v: OffsetValue | null): boolean {
    return list.length > 0 && list.every((x) => x === v);
}
