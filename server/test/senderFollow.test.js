// Receivers follow a changed sender once, not once per trigger.
const test = require("node:test");
const assert = require("node:assert");
const { followKey, alreadyFollowed, FOLLOW_WINDOW_MS } = require("../dist/lib/senderFollow.js");

test("the SDP is what the receivers follow, else the MXL or IS-07 parameters", () => {
    assert.equal(followKey({ manifestFile: "v=0\r\nm=audio 5004" }), "v=0\r\nm=audio 5004");
    assert.equal(followKey({ manifestFile: "", mxl: { flowId: "f", domainId: "d" } }), 'mxl:{"flowId":"f","domainId":"d"}');
    assert.equal(followKey({ manifestFile: "", is07: { connection_uri: "ws://h" } }), 'is07:{"connection_uri":"ws://h"}');
    assert.equal(followKey({ manifestFile: "" }), "");
    assert.equal(followKey(null), "");
});

test("the same stream a moment ago is not followed again", () => {
    const last = { key: "A", at: 1000 };
    assert.equal(alreadyFollowed(last, "A", 1000 + FOLLOW_WINDOW_MS - 1), true);
});

test("another stream, a later time or an unknown one is followed", () => {
    const last = { key: "A", at: 1000 };
    assert.equal(alreadyFollowed(last, "B", 1001), false);
    assert.equal(alreadyFollowed(last, "A", 1000 + FOLLOW_WINDOW_MS), false);
    assert.equal(alreadyFollowed(last, "", 1001), false);
    assert.equal(alreadyFollowed(undefined, "A", 1001), false);
});
