const test = require("node:test");
const assert = require("node:assert/strict");
const a = require("../dist/lib/senderActivation.js");
const { parseSettings } = require("../dist/lib/parseSettings.js");

test("activating senders is allowed unless Setup says no", () => {
    for (const s of [undefined, null, {}, { allowSenderActivation: true }]) assert.equal(a.senderActivationAllowed(s), true);
    assert.equal(a.senderActivationAllowed({ allowSenderActivation: false }), false);
});

test("a connection activates a sender only when both switches are on", () => {
    assert.equal(a.autoActivateAllowed({ autoActivateInactiveSender: true }), true);
    assert.equal(a.autoActivateAllowed({ autoActivateInactiveSender: false }), false);
    assert.equal(a.autoActivateAllowed({ autoActivateInactiveSender: true, allowSenderActivation: false }), false);
    assert.equal(a.autoActivateAllowed({}), false);
});

test("Auto-Activate Sender is on for new settings, a stored value stays", () => {
    const s = {}; parseSettings(s); assert.equal(s.autoActivateInactiveSender, true);
    const off = { autoActivateInactiveSender: false }; parseSettings(off); assert.equal(off.autoActivateInactiveSender, false);
});

test("settings without the switch get it switched on, a stored value stays", () => {
    const s = {}; parseSettings(s); assert.equal(s.allowSenderActivation, true);
    const off = { allowSenderActivation: false }; parseSettings(off); assert.equal(off.allowSenderActivation, false);
    const bad = { allowSenderActivation: "no" }; parseSettings(bad); assert.equal(bad.allowSenderActivation, true);
});
