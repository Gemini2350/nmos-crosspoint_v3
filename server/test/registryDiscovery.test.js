// Run with `npm test`, which compiles first: exercises the compiled helpers.
const test = require("node:test");
const assert = require("node:assert/strict");
const d = require("../dist/lib/registryDiscovery");

const TXT = { api_ver: "v1.0,v1.1,v1.2,v1.3", api_proto: "http", pri: "10", api_auth: "false" };

test("the Query API and the Registration API are different services", () => {
    assert.deepEqual(d.QUERY_SERVICES, ["_nmos-query._tcp"]);
    assert.deepEqual(d.REGISTER_SERVICES, ["_nmos-register._tcp", "_nmos-registration._tcp"]);
});

test("TXT strings from DNS and Buffers from mDNS read the same", () => {
    const strings = ["api_ver=v1.2,v1.3", "api_proto=http", "pri=10", "api_auth=false"];
    const want = { api_ver: "v1.2,v1.3", api_proto: "http", pri: "10", api_auth: "false" };
    assert.deepEqual(d.parseTxt(strings), want);
    assert.deepEqual(d.parseTxt(strings.map((s) => Buffer.from(s))), want);
    // keys in any case, the first one counts, a bare key is ""
    assert.deepEqual(d.parseTxt(["PRI=5", "pri=7", "flag"]), { pri: "5", flag: "" });
    assert.deepEqual(d.parseTxt(undefined), {});
});

test("an http API without authorization in a version we read is used, with its TXT pri", () => {
    const a = d.readAnnouncement(TXT, ["v1.3", "v1.2"]);
    assert.equal(a.ok, true);
    assert.equal(a.pri, 10);
    assert.deepEqual(a.versions, ["v1.0", "v1.1", "v1.2", "v1.3"]);
});

test("https, authorization and other versions are left out, but are no fault", () => {
    for (const [txt, wanted] of [
        [{ ...TXT, api_proto: "https" }, ["v1.3"]],
        [{ ...TXT, api_auth: "true" }, ["v1.3"]],
        [{ ...TXT, api_ver: "v1.0,v1.1" }, ["v1.3", "v1.2"]],
    ]) {
        const a = d.readAnnouncement(txt, wanted);
        assert.equal(a.ok, false, JSON.stringify(txt));
        assert.equal(a.fault, false, JSON.stringify(txt));
    }
});

test("missing or broken TXT records are a fault of the announcement", () => {
    const missing = d.readAnnouncement({ api_ver: "v1.3" }, ["v1.3"]);
    assert.equal(missing.ok, false);
    assert.equal(missing.fault, true);
    assert.match(missing.why, /api_proto, pri, api_auth/);
    assert.equal(d.readAnnouncement({}, ["v1.3"]).fault, true);
    assert.equal(d.readAnnouncement({ ...TXT, pri: "high" }, ["v1.3"]).fault, true);
    assert.equal(d.readAnnouncement({ ...TXT, api_proto: "ftp" }, ["v1.3"]).fault, true);
    assert.equal(d.readAnnouncement({ ...TXT, api_auth: "maybe" }, ["v1.3"]).fault, true);
});

test("api_auth is only required from v1.3 on", () => {
    const old = { api_ver: "v1.1,v1.2", api_proto: "http", pri: "0" };
    assert.equal(d.readAnnouncement(old, ["v1.3", "v1.2"]).ok, true);
    assert.equal(d.readAnnouncement({ ...old, api_ver: "v1.2,v1.3" }, ["v1.3"]).fault, true);
});

test("the API to use: best source, then lowest pri, then the one found first; old ones drop out", () => {
    const found = new Map();
    const add = (key, source, priority, seen) => found.set(key, { ip: key, port: 1, priority, source, domain: "", seen });
    add("m", "mdns", 0, 1000);
    add("d20", "dnssd", 20, 1000);
    add("d10a", "dnssd", 10, 1000);
    add("d10b", "dnssd", 10, 1000);
    assert.equal(d.pickApi(found, 1000, 5000).ip, "d10a");
    // d10a not announced any more: it ages out, the tie goes to d10b
    found.get("d10b").seen = 9000; found.get("d20").seen = 9000; found.get("m").seen = 9000;
    assert.equal(d.pickApi(found, 9000, 5000).ip, "d10b");
    assert.equal(found.has("d10a"), false);
    // only mDNS left
    found.delete("d10b"); found.delete("d20");
    assert.equal(d.pickApi(found, 9000, 5000).ip, "m");
    assert.equal(d.pickApi(new Map(), 0, 5000), null);
});
