const test = require("node:test");
const assert = require("node:assert");
const { LINK_OFFSET, linkOffsetInfo, linkOffsetLegs, linkOffsetProblem, buildLinkOffsetPatch, linkOffsetRefused, offsetText } = require("../dist/lib/linkOffset.js");

const leg = (v, more = {}) => ({ ...more, [LINK_OFFSET]: v });
const res = (on, ...legs) => ({ master_enable: on, transport_params: legs });

test("only a receiver listing it in its constraints has a link offset", () => {
    for (const c of [null, undefined, {}, [], [{}, {}], [{ multicast_ip: {} }], [null]]) {
        assert.strictEqual(linkOffsetInfo(c, res(true, leg(2000)), res(true, leg(2000))).supported, false);
    }
    // The Legacy2NMOS gateway: one leg with the limits of the Dante device.
    const info = linkOffsetInfo([leg({ minimum: 1000, maximum: 10979 })], res(true, leg(3000)), res(true, leg(2000)));
    assert.deepStrictEqual(info, { supported: true, connected: true, running: [2000], staged: [3000], min: 1000, max: 10979, values: null });
});

test("several legs: what all of them take, and only the legs that have it", () => {
    const c = [leg({ minimum: 500, maximum: 8000 }), { rtp_enabled: {} }, leg({ minimum: 1000, maximum: 20000 })];
    const info = linkOffsetInfo(c, res(false, leg(1), {}, leg("auto")), res(false, leg(2000), {}, {}));
    assert.deepStrictEqual([info.min, info.max, info.connected], [1000, 8000, false]);
    assert.deepStrictEqual([info.running, info.staged], [[2000, null], [1, "auto"]]);
    assert.deepStrictEqual(linkOffsetLegs(c), [true, false, true]);
    assert.deepStrictEqual(linkOffsetInfo([leg({ enum: [1000, 2000, "auto"] }), leg({ enum: [2000, 4000] })], null, null).values, [2000]);
});

test("a value outside the constraints is not sent", () => {
    const info = linkOffsetInfo([leg({ minimum: 1000, maximum: 10979 })], null, null);
    for (const ok of [1000, 3000, 10979, "auto"]) assert.strictEqual(linkOffsetProblem(ok, info), "");
    assert.strictEqual(linkOffsetProblem(999, info), "This receiver takes 1 ms to 10.979 ms.");
    assert.strictEqual(linkOffsetProblem(10980, info), "This receiver takes 1 ms to 10.979 ms.");
    for (const bad of [2.5, -1, NaN, "3000", "Auto", null, undefined, true]) assert.match(linkOffsetProblem(bad, info), /whole number/);
    assert.match(linkOffsetProblem(3000, linkOffsetInfo([{}], null, null)), /no link offset/);
    assert.strictEqual(linkOffsetProblem(5, linkOffsetInfo([leg({ minimum: 10 })], null, null)), "This receiver takes at least 0.01 ms.");
    assert.strictEqual(linkOffsetProblem(50, linkOffsetInfo([leg({ maximum: 10 })], null, null)), "This receiver takes at most 0.01 ms.");
    assert.strictEqual(linkOffsetProblem(3000, linkOffsetInfo([leg({ enum: [1000, 2000] })], null, null)), "This receiver takes 1 ms, 2 ms.");
    // No limits given: the device answers for itself. 0 is in the register's schema.
    for (const v of [0, 999999]) assert.strictEqual(linkOffsetProblem(v, linkOffsetInfo([leg({})], null, null)), "");
});

test("the PATCH carries nothing but the link offset, and activates only a receiver that is on", () => {
    assert.deepStrictEqual(buildLinkOffsetPatch(3000, [true, false], true),
        { transport_params: [{ ext_link_offset_delay: 3000 }, {}], activation: { mode: "activate_immediate" } });
    assert.deepStrictEqual(buildLinkOffsetPatch("auto", [true, true], false),
        { transport_params: [{ ext_link_offset_delay: "auto" }, { ext_link_offset_delay: "auto" }] });
});

test("a device that answers 200 and keeps its value did not take it", () => {
    assert.strictEqual(linkOffsetRefused(3000, res(true, leg(3000)), [true]), "");
    assert.strictEqual(linkOffsetRefused(3000, res(true, leg(2000)), [true]), "answered 200, but its link offset is still 2 ms.");
    assert.strictEqual(linkOffsetRefused(3000, res(true, {}, leg(2000)), [true, false]), "");
    assert.strictEqual(linkOffsetRefused(3000, "", [true]), "");
    assert.strictEqual(linkOffsetRefused("auto", res(true, leg(500)), [true]), "");
    assert.deepStrictEqual([0, 125, 3000, 10979, "auto"].map(offsetText), ["0 ms", "0.125 ms", "3 ms", "10.979 ms", "auto"]);
});
