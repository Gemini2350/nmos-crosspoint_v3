/*
 * The link offset of a receiver: ext_link_offset_delay of the NMOS Parameter
 * Registers ("Link Offset Delay", ST 2110-10 and VSF TR-10-8), the delay a
 * receiver plays a stream out with. An IS-05 transport parameter of receivers
 * only, in whole microseconds, or "auto" = the shortest delay it can do.
 *
 * Only a receiver listing it in its /constraints has it. "auto" cannot be
 * told from there (IS-05: implementations SHOULD NOT indicate it), so it is
 * offered and the device answers for itself.
 *
 * Set on its own: IS-05 leaves every field missing in a PATCH unchanged,
 * "even if they are a child of a property", so a connection stays as it is
 * and a later connect, which does not send it, keeps the value.
 */

export const LINK_OFFSET = "ext_link_offset_delay";

export type LinkOffsetValue = number | "auto";

export interface LinkOffsetInfo {
    supported: boolean;
    connected: boolean;                      // master_enable in /active
    running: (LinkOffsetValue | null)[];     // /active, per leg that has it
    staged: (LinkOffsetValue | null)[];      // /staged, likewise
    min: number | null;                      // µs, over all legs
    max: number | null;
    values: LinkOffsetValue[] | null;        // an enum in the constraints, null = none
}

export const NO_LINK_OFFSET: LinkOffsetInfo = { supported: false, connected: false, running: [], staged: [], min: null, max: null, values: null };

const isValue = (v: any): v is LinkOffsetValue => v === "auto" || (typeof v === "number" && Number.isInteger(v) && v >= 0);

/** Which legs have the parameter, from the receiver's /constraints: one entry
 *  per leg, all false when it has none or they could not be read. */
export function linkOffsetLegs(constraints: any): boolean[] {
    if (!Array.isArray(constraints)) return [];
    return constraints.map((leg) => !!leg && typeof leg === "object" && LINK_OFFSET in leg);
}

function valuesOf(resource: any, legs: boolean[]): (LinkOffsetValue | null)[] {
    const out: (LinkOffsetValue | null)[] = [];
    legs.forEach((has, i) => {
        if (!has) return;
        const v = resource?.transport_params?.[i]?.[LINK_OFFSET];
        out.push(isValue(v) ? v : null);
    });
    return out;
}

/** What the window shows, from the receiver's three IS-05 resources. A value
 *  goes to every leg, so the limits are what all of them take. */
export function linkOffsetInfo(constraints: any, staged: any, active: any): LinkOffsetInfo {
    const legs = linkOffsetLegs(constraints);
    if (!legs.includes(true)) return { ...NO_LINK_OFFSET };
    let min: number | null = null, max: number | null = null, values: LinkOffsetValue[] | null = null;
    constraints.forEach((leg: any, i: number) => {
        if (!legs[i]) return;
        const c = leg[LINK_OFFSET] || {};
        if (typeof c.minimum === "number") min = min === null ? c.minimum : Math.max(min, c.minimum);
        if (typeof c.maximum === "number") max = max === null ? c.maximum : Math.min(max, c.maximum);
        if (Array.isArray(c.enum)) {
            const list = c.enum.filter(isValue);
            values = values === null ? list : (values as LinkOffsetValue[]).filter((v) => list.includes(v));
        }
    });
    return { supported: true, connected: active?.master_enable === true, running: valuesOf(active, legs), staged: valuesOf(staged, legs), min, max, values };
}

/** Milliseconds as people write them: 3000 -> "3 ms", 10979 -> "10.979 ms". */
export function offsetText(v: LinkOffsetValue): string {
    return v === "auto" ? "auto" : +(v / 1000).toFixed(3) + " ms";
}

/** Why this value cannot be sent, "" when it can. */
export function linkOffsetProblem(value: any, info: LinkOffsetInfo): string {
    if (!info.supported) return "This receiver has no link offset (" + LINK_OFFSET + ") in IS-05.";
    if (!isValue(value)) return "The link offset is a whole number of microseconds, or \"auto\".";
    if (value === "auto") return "";
    if (info.values && !info.values.includes(value)) return "This receiver takes " + info.values.map(offsetText).join(", ") + ".";
    if ((info.min !== null && value < info.min) || (info.max !== null && value > info.max)) {
        return "This receiver takes " + (info.max === null ? "at least " + offsetText(info.min!) :
            info.min === null ? "at most " + offsetText(info.max) : offsetText(info.min) + " to " + offsetText(info.max)) + ".";
    }
    return "";
}

/**
 * The PATCH: this parameter alone, on the legs that have it ({} changes
 * nothing on the others). A receiver that is on is activated again, or the
 * value would only be staged. One that is off is left off and gets no
 * activation: the value waits in /staged for its next connection.
 */
export function buildLinkOffsetPatch(value: LinkOffsetValue, legs: boolean[], connected: boolean): any {
    const patch: any = { transport_params: legs.map((has) => has ? { [LINK_OFFSET]: value } : {}) };
    if (connected) patch.activation = { mode: "activate_immediate" };
    return patch;
}

/** Did the device take it? Its answer is /staged as it is now. "" = yes, or
 *  it does not say. "auto" may come back as the delay it chose. */
export function linkOffsetRefused(value: LinkOffsetValue, response: any, legs: boolean[]): string {
    if (value === "auto") return "";
    const other = valuesOf(response, legs).find((v) => v !== null && v !== value);
    return other === undefined || other === null ? "" : "answered 200, but its link offset is still " + offsetText(other) + ".";
}
