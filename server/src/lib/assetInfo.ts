/*
 * Manufacturer and product of a Node or Device, as it says itself:
 *  - AMWA BCP-002-02 (Asset Distinguishing Information), IS-04 tags;
 *  - the NcDeviceManager of its IS-12 device model (MS-05-02), read by the
 *    BCP-008 client over the connection it has anyway.
 * The tags come first, the device model fills what they leave out. Nothing
 * is guessed from labels, descriptions or vendor-specific tags.
 */

/** From NcDeviceManager: manufacturer (3p2), product (3p3), serialNumber (3p4). */
export interface DeviceManagerInfo {
    manufacturer: string;
    product: string;
    revision: string;
    serial: string;
}

/** The raw property values; null when they name neither manufacturer nor
 *  product. A property the device does not answer is undefined. */
export function deviceManagerInfo(manufacturer: any, product: any, serial: any): DeviceManagerInfo | null {
    const str = (v: any) => (typeof v === "string" ? v.trim() : "");
    const i = { manufacturer: str(manufacturer?.name), product: str(product?.name), revision: str(product?.revisionLevel), serial: str(serial) };
    return i.manufacturer || i.product ? i : null;
}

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

/** null when nothing names manufacturer or product. */
export function assetInfo(tags: any, model: DeviceManagerInfo | null = null): AssetInfo | null {
    const manufacturer = value(tags, "manufacturer") || model?.manufacturer || "";
    const product = value(tags, "product") || model?.product || "";
    if (!manufacturer && !product) return null;
    const lines: string[] = [];
    const add = (k: string, v: string) => { if (v) lines.push(k + ": " + v); };
    add("Manufacturer", manufacturer);
    add("Product name", product);
    add("Instance", value(tags, "instance-id"));
    add("Function", value(tags, "function"));
    add("Revision", model?.revision || "");
    add("Serial number", model?.serial || "");
    return { text: [manufacturer, product].filter((x) => !!x).join(" · "), tooltip: lines.join("\n") };
}
