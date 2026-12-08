/*
 * AMWA IS-13 NMOS Annotation: a resource's description and its user tags,
 * for the Details page and its Edit window. Pure: no state, no I/O.
 *
 * IS-13 (Behaviour: Read-Write Tags) makes the namespace
 * `urn:x-nmos:tag:user:` read-write on every implementation; tags in other
 * namespaces, such as BCP-002-01 grouping hints and BCP-002-02 asset tags,
 * may be read-only, so they are only shown here, never written.
 */

export const USER_TAG_PREFIX = "urn:x-nmos:tag:user:";

/** A user tag as the UI shows it: the name without the prefix, decoded, and
 *  the values joined with ", ". */
export interface NotesTag { name: string; value: string; }

export interface ResourceNotes {
    /** The description as the resource has it (trimmed). */
    description: string;
    /** Shown under the name: "" when there is none or it repeats the label. */
    shown: string;
    /** The user tags, in the order the resource lists them. */
    tags: NotesTag[];
    /** Every other tag, read-only here: a readable name and the values. */
    fixed: NotesTag[];
    /** Description and user tags, one per line: tooltip and name search. */
    text: string;
    /** The user tags alone, "Name: value" one per line: the Details page
     *  shows them on hover, "" when there are none. */
    tagText: string;
}

// RFC 8141: the characters a URN's NSS may carry as they are; everything
// else, "%" included, is percent-encoded (IS-13, Behaviour: Additional
// Limitations, notes on URNs).
const NSS_CHAR = /[A-Za-z0-9\-._~!$&'()*+,;=:@\/]/;

/** A tag name as typed, as the end of a URN. */
export function encodeTagName(name: string): string {
    let out = "";
    for (const ch of name) {
        if (NSS_CHAR.test(ch)) { out += ch; continue; }
        for (const b of Buffer.from(ch, "utf8")) { out += "%" + b.toString(16).toUpperCase().padStart(2, "0"); }
    }
    return out;
}

/** The end of a URN, readable again; left as it is when it does not decode. */
export function decodeTagName(nss: string): string {
    try { return decodeURIComponent(nss); } catch (e) { return nss; }
}

const FIXED_NAMES: { [prefix: string]: string } = {
    "urn:x-nmos:tag:asset:manufacturer/": "Manufacturer",
    "urn:x-nmos:tag:asset:product/": "Product",
    "urn:x-nmos:tag:asset:instance-id/": "Instance",
    "urn:x-nmos:tag:asset:function/": "Function",
    "urn:x-nmos:tag:grouphint/": "Group hint",
};

function fixedName(key: string): string {
    for (const p of Object.keys(FIXED_NAMES)) { if (key.startsWith(p)) return FIXED_NAMES[p]; }
    return key;
}

function values(v: any): string[] {
    return (Array.isArray(v) ? v : []).filter((x: any) => typeof x === "string").map((x: string) => x.trim()).filter((x: string) => x !== "");
}

/** The notes of an IS-04 resource (node, device, sender, receiver); null
 *  when it has neither a description nor any tag. */
export function resourceNotes(resource: any): ResourceNotes | null {
    if (!resource || typeof resource !== "object") return null;
    const description = typeof resource.description === "string" ? resource.description.trim() : "";
    const label = typeof resource.label === "string" ? resource.label.trim() : "";
    const tags: NotesTag[] = [], fixed: NotesTag[] = [];
    const all = (resource.tags && typeof resource.tags === "object") ? resource.tags : {};
    for (const key of Object.keys(all)) {
        const v = values(all[key]);
        if (key.startsWith(USER_TAG_PREFIX)) {
            const name = decodeTagName(key.substring(USER_TAG_PREFIX.length));
            if (name) tags.push({ name, value: v.join(", ") });
        } else if (v.length > 0) {
            fixed.push({ name: fixedName(key), value: v.join(", ") });
        }
    }
    if (!description && tags.length === 0 && fixed.length === 0) return null;
    const shown = description && description !== label ? description : "";
    const lines = tags.map((t) => t.value ? t.name + ": " + t.value : t.name);
    const text = [shown, ...lines].filter((x) => x).join("\n");
    return { description, shown, tags, fixed, text, tagText: lines.join("\n") };
}

export interface WantedNotes { description: string; tags: Array<{ name: string; value: string }>; }

/**
 * The PATCH that turns the resource's description and user tags into the
 * wanted ones, with only what changes (IS-13, Behaviour: Setting Values):
 * the description when it differs, a tag that is new or has another value,
 * and null for a user tag that is gone. Other tags are never in it.
 * `error` is set, and `patch` null, when the wanted notes cannot be sent.
 */
export function buildNotesPatch(resource: any, wanted: WantedNotes): { patch: any | null, error: string } {
    const patch: any = {};
    const cur = (resource && typeof resource.description === "string") ? resource.description.trim() : "";
    const description = (typeof wanted?.description === "string" ? wanted.description : "").trim();
    if (description !== cur) patch.description = description;

    const have = (resource?.tags && typeof resource.tags === "object") ? resource.tags : {};
    const keep = new Set<string>();
    const tags: any = {};
    for (const t of (Array.isArray(wanted?.tags) ? wanted.tags : [])) {
        const name = (typeof t?.name === "string" ? t.name : "").trim();
        const value = (typeof t?.value === "string" ? t.value : "").trim();
        if (!name && !value) continue;
        if (!name) return { patch: null, error: "Every tag needs a name." };
        if (!value) return { patch: null, error: "The tag \"" + name + "\" needs a value." };
        const key = USER_TAG_PREFIX + encodeTagName(name);
        if (keep.has(key)) return { patch: null, error: "The tag \"" + name + "\" is there twice." };
        keep.add(key);
        if (values(have[key]).join(", ") !== value) tags[key] = [value];
    }
    for (const key of Object.keys(have)) {
        if (key.startsWith(USER_TAG_PREFIX) && !keep.has(key)) tags[key] = null;
    }
    if (Object.keys(tags).length > 0) patch.tags = tags;
    return { patch, error: "" };
}

/** Reset the description and every user tag (IS-13, Behaviour: Resetting
 *  Values). Named one by one rather than `tags: null`, which would reset
 *  the read-write tags of other namespaces too. */
export function buildNotesResetPatch(resource: any): any {
    const patch: any = { description: null };
    const keys = Object.keys((resource?.tags && typeof resource.tags === "object") ? resource.tags : {}).filter((k) => k.startsWith(USER_TAG_PREFIX));
    if (keys.length > 0) {
        patch.tags = {};
        for (const k of keys) patch.tags[k] = null;
    }
    return patch;
}

/** A tag the Details page can group devices by: `key` tells user tags
 *  ("user:<name>") from asset tags ("asset:<kind>"), `label` is what the
 *  operator reads, `value` the values joined with ", ". */
export interface GroupTag { key: string; label: string; value: string; }

// Asset tags that sort devices into kinds (BCP-002-02). The instance id is
// one per device and a grouphint belongs to senders and receivers, so
// neither would group anything.
const GROUP_ASSETS: { [prefix: string]: [string, string] } = {
    "urn:x-nmos:tag:asset:manufacturer/": ["asset:manufacturer", "Manufacturer"],
    "urn:x-nmos:tag:asset:product/": ["asset:product", "Product"],
    "urn:x-nmos:tag:asset:function/": ["asset:function", "Function"],
};

/** The tags a device can be grouped by, from its own tags and then its
 *  node's for those the device does not carry (nodes often hold the room
 *  or the rack for all their devices). Tags without a value are left out. */
export function groupTags(...resources: any[]): GroupTag[] {
    const out: GroupTag[] = [];
    const seen = new Set<string>();
    for (const r of resources) {
        const all = (r?.tags && typeof r.tags === "object") ? r.tags : {};
        for (const key of Object.keys(all)) {
            const value = values(all[key]).join(", ");
            if (!value) continue;
            let k = "", label = "";
            if (key.startsWith(USER_TAG_PREFIX)) {
                label = decodeTagName(key.substring(USER_TAG_PREFIX.length));
                k = "user:" + label;
            } else {
                const p = Object.keys(GROUP_ASSETS).find((x) => key.startsWith(x));
                if (p) [k, label] = GROUP_ASSETS[p];
            }
            if (!k || !label || seen.has(k)) continue;
            seen.add(k);
            out.push({ key: k, label, value });
        }
    }
    return out;
}
