// IS-13: description and user tags of a resource, and the PATCH that changes them.
const test = require("node:test");
const assert = require("node:assert");
const n = require("../dist/lib/annotationNotes.js");

const U = "urn:x-nmos:tag:user:";

test("notes split user tags from the rest and hide a description that repeats the label", () => {
    const r = n.resourceNotes({ label: "Stagebox", description: " Rack 3, HE 12 ", tags: {
        [U + "Studio"]: ["2"], [U + "B%C3%BChne"]: ["links", "vorne"],
        "urn:x-nmos:tag:asset:manufacturer/v1.0": ["ACME"], "urn:x-nmos:tag:grouphint/v1.0": ["Cam 1:Video"],
        "urn:x-vendor:empty": [],
    } });
    assert.equal(r.description, "Rack 3, HE 12");
    assert.equal(r.shown, "Rack 3, HE 12");
    assert.deepEqual(r.tags, [{ name: "Studio", value: "2" }, { name: "Bühne", value: "links, vorne" }]);
    assert.deepEqual(r.fixed, [{ name: "Manufacturer", value: "ACME" }, { name: "Group hint", value: "Cam 1:Video" }]);
    assert.equal(r.text, "Rack 3, HE 12\nStudio: 2\nBühne: links, vorne");
    const same = n.resourceNotes({ label: "Gateway", description: "Gateway", tags: {} });
    assert.equal(same.description, "Gateway");
    assert.equal(same.shown, "");
    assert.equal(same.text, "");
    assert.equal(n.resourceNotes({ label: "x", description: "", tags: {} }), null);
    assert.equal(n.resourceNotes(null), null);
});

test("tag names are percent-encoded where a URN does not allow the character", () => {
    assert.equal(n.encodeTagName("Studio"), "Studio");
    assert.equal(n.encodeTagName("Raum Nr"), "Raum%20Nr");
    assert.equal(n.encodeTagName("Bühne"), "B%C3%BChne");
    assert.equal(n.encodeTagName("100%"), "100%25");
    assert.equal(n.encodeTagName("a:b/c"), "a:b/c");
    assert.equal(n.decodeTagName("B%C3%BChne"), "Bühne");
    assert.equal(n.decodeTagName("bad%E0"), "bad%E0");
});

test("the PATCH carries only what changes", () => {
    const res = { description: "Rack 3", tags: { [U + "Studio"]: ["2"], [U + "Rack"]: ["3"], "urn:x-nmos:tag:asset:product/v1.0": ["GW"] } };
    // nothing changed
    assert.deepEqual(n.buildNotesPatch(res, { description: " Rack 3 ", tags: [{ name: "Studio", value: "2" }, { name: "Rack", value: "3" }] }),
        { patch: {}, error: "" });
    // new description, one value changed, one tag new, one removed; the asset tag is left alone
    assert.deepEqual(n.buildNotesPatch(res, { description: "Rack 4", tags: [{ name: "Studio", value: "3" }, { name: "Raum Nr", value: "12" }] }),
        { patch: { description: "Rack 4", tags: { [U + "Studio"]: ["3"], [U + "Raum%20Nr"]: ["12"], [U + "Rack"]: null } }, error: "" });
    // a cleared description is sent as empty, not as a reset
    assert.deepEqual(n.buildNotesPatch(res, { description: "", tags: [{ name: "Studio", value: "2" }, { name: "Rack", value: "3" }] }).patch, { description: "" });
    // an empty row is skipped
    assert.deepEqual(n.buildNotesPatch(res, { description: "Rack 3", tags: [{ name: "Studio", value: "2" }, { name: "Rack", value: "3" }, { name: " ", value: "" }] }).patch, {});
});

test("tags without name or value, or twice, are refused", () => {
    assert.equal(n.buildNotesPatch({}, { description: "", tags: [{ name: "", value: "2" }] }).error, "Every tag needs a name.");
    assert.equal(n.buildNotesPatch({}, { description: "", tags: [{ name: "Studio", value: " " }] }).error, "The tag \"Studio\" needs a value.");
    const twice = n.buildNotesPatch({}, { description: "", tags: [{ name: "Studio", value: "1" }, { name: " Studio", value: "2" }] });
    assert.equal(twice.error, "The tag \"Studio\" is there twice.");
    assert.equal(twice.patch, null);
});

test("a reset names the description and every user tag, never tags: null", () => {
    const res = { description: "x", tags: { [U + "Studio"]: ["2"], "urn:x-nmos:tag:grouphint/v1.0": ["a:b"] } };
    assert.deepEqual(n.buildNotesResetPatch(res), { description: null, tags: { [U + "Studio"]: null } });
    assert.deepEqual(n.buildNotesResetPatch({ description: "x", tags: {} }), { description: null });
});

test("tags to group by: device first, node fills in, assets by kind", () => {
    const dev = { tags: {
        "urn:x-nmos:tag:user:Raum": ["Regie 4"],
        "urn:x-nmos:tag:user:Leer": [],
        "urn:x-nmos:tag:asset:manufacturer/v1.0": ["ACME"],
        "urn:x-nmos:tag:asset:instance-id/v1.0": ["SN 1"],
        "urn:x-nmos:tag:grouphint/v1.0": ["x:y"],
    } };
    const node = { tags: { "urn:x-nmos:tag:user:Raum": ["Regie 9"], "urn:x-nmos:tag:user:Rack%204": ["A", "B"] } };
    assert.deepStrictEqual(n.groupTags(dev, node), [
        { key: "user:Raum", label: "Raum", value: "Regie 4" },
        { key: "asset:manufacturer", label: "Manufacturer", value: "ACME" },
        { key: "user:Rack 4", label: "Rack 4", value: "A, B" },
    ]);
    assert.deepStrictEqual(n.groupTags(null, undefined), []);
    assert.strictEqual(n.resourceNotes(node).tagText, "Raum: Regie 9\nRack 4: A, B");
});
