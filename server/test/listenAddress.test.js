// settings.server.address: which address the web server listens on.
const test = require("node:test");
const assert = require("node:assert");
const { listenAddress, isAnyAddress, advertisedListenAddress } = require("../dist/lib/listenAddress.js");

test("missing or empty is every interface, without a complaint", () => {
    for (const v of [undefined, null, "", "  "]) {
        assert.deepEqual(listenAddress(v), { address: "0.0.0.0", problem: "" });
    }
});

test("an IP address is taken as it is", () => {
    assert.deepEqual(listenAddress("127.0.0.1"), { address: "127.0.0.1", problem: "" });
    assert.deepEqual(listenAddress(" 10.1.2.3 "), { address: "10.1.2.3", problem: "" });
    assert.deepEqual(listenAddress("::"), { address: "::", problem: "" });
    assert.deepEqual(listenAddress("0.0.0.0"), { address: "0.0.0.0", problem: "" });
});

test("anything else is every interface, and says why", () => {
    for (const v of ["localhost", "10.1.2", "300.1.1.1", 80, {}, "[::1]"]) {
        const r = listenAddress(v);
        assert.equal(r.address, "0.0.0.0");
        assert.match(r.problem, /is not an IP address/);
    }
});

test("every interface is 0.0.0.0 or ::", () => {
    assert.equal(isAnyAddress("0.0.0.0"), true);
    assert.equal(isAnyAddress("::"), true);
    assert.equal(isAnyAddress("10.1.2.3"), false);
});

const ifs = {
    lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    en0: [{ family: "IPv6", internal: false, address: "fe80::1" }, { family: "IPv4", internal: false, address: "10.1.2.3" }],
    en1: [{ family: "IPv4", internal: false, address: "192.0.2.7" }],
};

test("the virtual node advertises the one address the server listens on", () => {
    assert.equal(advertisedListenAddress("192.0.2.7", ifs), "192.0.2.7");
    assert.equal(advertisedListenAddress("10.1.2.3", ifs), "10.1.2.3");
});

test("listening everywhere, on loopback or on a foreign address changes nothing", () => {
    assert.equal(advertisedListenAddress("0.0.0.0", ifs), "");
    assert.equal(advertisedListenAddress(undefined, ifs), "");
    assert.equal(advertisedListenAddress("127.0.0.1", ifs), "");
    assert.equal(advertisedListenAddress("10.9.9.9", ifs), "");
    assert.equal(advertisedListenAddress("garbage", ifs), "");
});
