/*
 * Receivers following a sender whose stream changed. A change of address
 * moves them twice: once after our own PATCH of the sender, and once when its
 * changed SDP is read. Both are kept, a slow device renews its SDP late, but
 * the second finds the receivers where the first put them.
 */

/** How long a move to the same SDP counts as already done. */
export const FOLLOW_WINDOW_MS = 10_000;

export interface Followed { key: string, at: number }

/** What the receivers are moved to: the SDP, or for a sender without one
 *  (MXL, IS-07) the parameters they are staged with. "" = nothing known. */
export function followKey(info: any): string {
    if (!info) return "";
    if (typeof info.manifestFile === "string" && info.manifestFile.trim() !== "") return info.manifestFile;
    if (info.mxl) return "mxl:" + JSON.stringify(info.mxl);
    if (info.is07) return "is07:" + JSON.stringify(info.is07);
    return "";
}

/** Whether the receivers were moved to `key` a moment ago. An unknown key
 *  never counts: then they are moved, as before. */
export function alreadyFollowed(last: Followed | undefined, key: string, now: number): boolean {
    return !!last && key !== "" && last.key === key && now - last.at < FOLLOW_WINDOW_MS;
}
