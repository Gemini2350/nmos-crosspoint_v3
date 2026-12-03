/*
 * AMWA BCP-002-02 (Asset Distinguishing Information): what a Node or Device
 * says about itself in its IS-04 tags. Only these tags count -- nothing is
 * guessed from labels, descriptions or vendor-specific tags.
 */

const PREFIX = "urn:x-nmos:tag:asset:";

export interface AssetInfo {
    /** "Manufacturer · Product name", whichever are there. */
    text: string;
    /** One line per fact, "\n"-separated, instance and function included. */
    tooltip: string;
}

/** The values of one asset tag (v1.x), joined; "" when it is not there. */
function value(tags: any, name: string): string {
    const keys = Object.keys(tags || {}).filter((k) => k.startsWith(PREFIX + name + "/v1.")).sort().reverse();
    for (const k of keys) {
        const v = (Array.isArray(tags[k]) ? tags[k] : []).filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim());
        if (v.length > 0) return v.join(", ");
    }
    return "";
}

/** null when the resource names neither manufacturer nor product. */
export function assetInfo(tags: any): AssetInfo | null {
    const manufacturer = value(tags, "manufacturer"), product = value(tags, "product");
    if (!manufacturer && !product) return null;
    const lines: string[] = [];
    const add = (k: string, v: string) => { if (v) lines.push(k + ": " + v); };
    add("Manufacturer", manufacturer);
    add("Product name", product);
    add("Instance", value(tags, "instance-id"));
    add("Function", value(tags, "function"));
    return { text: [manufacturer, product].filter((x) => !!x).join(" · "), tooltip: lines.join("\n") };
}
