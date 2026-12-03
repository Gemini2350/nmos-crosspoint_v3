const test = require("node:test");
const assert = require("node:assert/strict");
const { assetInfo } = require("../dist/lib/assetInfo.js");
const T = "urn:x-nmos:tag:asset:";

test("manufacturer and product name come from the BCP-002-02 tags", () => {
    const a = assetInfo({ [T + "manufacturer/v1.0"]: ["dhd.audio"], [T + "product/v1.0"]: ["7067"], [T + "instance-id/v1.0"]: ["W92"], [T + "function/v1.0"]: ["AES67 Bridge"] });
    assert.equal(a.text, "dhd.audio · 7067");
    assert.equal(a.tooltip, "Manufacturer: dhd.audio\nProduct name: 7067\nInstance: W92\nFunction: AES67 Bridge");
});

test("one of the two is enough, neither is nothing", () => {
    assert.equal(assetInfo({ [T + "product/v1.0"]: ["7067"] }).text, "7067");
    assert.equal(assetInfo({ [T + "instance-id/v1.0"]: ["1"] }), null);
    for (const t of [undefined, null, {}, { [T + "manufacturer/v1.0"]: [" "] }, { [T + "manufacturer/v1.0"]: "x" }]) assert.equal(assetInfo(t), null);
});

test("nothing is guessed from other tags", () => {
    assert.equal(assetInfo({ "urn:x-nmos:tag:stsn:discovery": ["stsn:vendor:merging", "stsn:product:HAPI_MkII"] }), null);
});

const { deviceManagerInfo } = require("../dist/lib/assetInfo.js");
const model = deviceManagerInfo({ name: "ACME", organizationId: null }, { name: "Box 1", key: "b1", revisionLevel: "2.3" }, "SN-7");

test("the IS-12 device manager names manufacturer, product, revision and serial", () => {
    assert.equal(assetInfo({}, model).text, "ACME · Box 1");
    assert.equal(assetInfo({}, model).tooltip, "Manufacturer: ACME\nProduct name: Box 1\nRevision: 2.3\nSerial number: SN-7");
    assert.equal(deviceManagerInfo(undefined, { name: "Box 1" }, undefined).product, "Box 1");
    for (const a of [[undefined, undefined, "SN"], [{ name: "" }, { name: " " }, ""], [null, null, null], ["ACME", "Box", "x"]]) assert.equal(deviceManagerInfo(...a), null);
});

test("the BCP-002-02 tags come first, the device model fills the gaps", () => {
    const a = assetInfo({ [T + "manufacturer/v1.0"]: ["Acme Inc."] }, model);
    assert.equal(a.text, "Acme Inc. · Box 1");
});
