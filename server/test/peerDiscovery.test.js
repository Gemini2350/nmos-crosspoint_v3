// Run with `npm test`, which compiles first: exercises the compiled module.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const p = require("../dist/lib/peerDiscovery");

const VER = { ver_slf: "0", ver_dvc: "0", ver_src: "0", ver_flw: "0", ver_snd: "0", ver_rcv: "0" };
const TXT = { api_ver: "v1.2,v1.3", api_proto: "http", api_auth: "false", ...VER };
const WANT = ["v1.3", "v1.2"];

test("a Node in peer-to-peer mode is read with the preferred version", () => {
    const a = p.readNodeAnnouncement(TXT, WANT);
    assert.equal(a.ok, true);
    assert.equal(a.version, "v1.3");
    assert.deepEqual(a.ver, { self: "0", devices: "0", sources: "0", flows: "0", senders: "0", receivers: "0" });
    assert.equal(p.readNodeAnnouncement({ ...TXT, api_ver: "v1.2" }, WANT).version, "v1.2");
});

test("a Node without ver_ records is registered somewhere and left alone", () => {
    const a = p.readNodeAnnouncement({ api_ver: "v1.2,v1.3", api_proto: "http", api_auth: "false" }, WANT);
    assert.equal(a.ok, false);
    assert.equal(a.peer, false);
    assert.equal(a.fault, false);
});

test("missing MUST records are faults", () => {
    const some = { ...TXT }; delete some.ver_rcv;
    let a = p.readNodeAnnouncement(some, WANT);
    assert.equal(a.ok, false); assert.equal(a.fault, true); assert.match(a.why, /ver_rcv/);
    const noAuth = { ...TXT }; delete noAuth.api_auth;
    a = p.readNodeAnnouncement(noAuth, WANT);
    assert.equal(a.fault, true); assert.match(a.why, /api_auth/);
    // api_auth is a MUST only from v1.3 on
    assert.equal(p.readNodeAnnouncement({ ...noAuth, api_ver: "v1.2" }, WANT).ok, true);
    const noProto = { ...TXT }; delete noProto.api_proto;
    assert.equal(p.readNodeAnnouncement(noProto, WANT).fault, true);
});

test("https, authorization and other versions are skipped, not faults", () => {
    for (const t of [{ ...TXT, api_proto: "https" }, { ...TXT, api_auth: "true" }, { ...TXT, api_ver: "v1.4" }]) {
        const a = p.readNodeAnnouncement(t, WANT);
        assert.equal(a.ok, false); assert.equal(a.fault, false); assert.equal(a.peer, true);
    }
});

test("only changed counters are read again", () => {
    const before = { self: "0", devices: "0", sources: "0", flows: "0", senders: "3", receivers: "0" };
    assert.deepEqual(p.changedResources(before, { ...before, senders: "4" }), ["senders"]);
    assert.deepEqual(p.changedResources(before, { ...before, self: "1", flows: "1" }), ["self", "flows"]);
    assert.deepEqual(p.changedResources(before, before), []);
});

test("peer-to-peer waits for the registry and never runs beside one", () => {
    const base = { enabled: true, registryConnected: false, startedAt: 1000, lastRegistryAt: 0 };
    assert.equal(p.peerToPeerWait({ ...base, now: 1000 }), p.START_GRACE_MS);
    assert.equal(p.peerToPeerWait({ ...base, now: 1000 + p.START_GRACE_MS }), 0);
    assert.equal(p.peerToPeerWait({ ...base, now: 99999, registryConnected: true }), -1);
    assert.equal(p.peerToPeerWait({ ...base, now: 99999, enabled: false }), -1);
    // after a registry was lost, the longer wait counts from the loss
    assert.equal(p.peerToPeerWait({ ...base, lastRegistryAt: 50000, now: 60000 }), p.LOSS_GRACE_MS - 10000);
});

test("Node API URLs have no trailing slash", () => {
    assert.equal(p.nodeApiUrl("10.0.0.1", 80, "v1.3", "senders"), "http://10.0.0.1:80/x-nmos/node/v1.3/senders");
    assert.equal(p.nodeApiUrl("fe80::1", 8080, "v1.3", "self"), "http://[fe80::1]:8080/x-nmos/node/v1.3/self");
});

// ---- the running part, against a small Node API on loopback --------------

function nodeApi() {
    const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
    const data = {
        self: { id: id(1), label: "Test Node", version: "1:0" },
        devices: [{ id: id(2), node_id: id(1), label: "Dev", version: "1:0" }],
        sources: [{ id: id(3), device_id: id(2), version: "1:0" }],
        flows: [{ id: id(4), source_id: id(3), version: "1:0" }],
        senders: [{ id: id(5), device_id: id(2), label: "S1", version: "1:0" }],
        receivers: [],
    };
    const hits = [];
    const server = http.createServer((q, s) => {
        const m = /^\/x-nmos\/node\/v1\.3\/(\w+)$/.exec(q.url);
        hits.push(q.url);
        if (q.method !== "GET" || !m || !(m[1] in data)) { s.writeHead(404); return s.end(); }
        s.writeHead(200, { "content-type": "application/json" });
        s.end(JSON.stringify(data[m[1]]));
    });
    return { data, hits, server, id };
}

function sink(over = {}) {
    const state = { nodes: {}, devices: {}, sources: {}, flows: {}, senders: {}, receivers: {} };
    const s = {
        state, registry: false, on: true, queries: 0, local: null,
        apply(type, items, source) {
            s.applied.push(...items.map((it) => type + (it.post ? " +" : " -") + it.path));
            for (const it of items) {
                if (it.post) state[type][it.path] = { ...it.post, _sourceRegistry: source };
                else delete state[type][it.path];
            }
        },
        idsOf: (type, source) => Object.keys(state[type]).filter((k) => state[type][k]._sourceRegistry === source),
        versionOf: (type, id, source) => (state[type][id] && state[type][id]._sourceRegistry === source) ? state[type][id].version || "" : "",
        applied: [],
        registryConnected: () => s.registry,
        enabled: () => s.on,
        wantedVersions: () => WANT,
        query() { s.queries++; },
        localResources: () => s.local,
        changed() {},
        ...over,
    };
    return s;
}

// Until every Node API read has finished (a fixed wait was too short for six
// reads on a busy machine right after tsc).
const settle = async (pd) => {
    const end = Date.now() + 5000;
    do { await new Promise((r) => setTimeout(r, 20)); }
    while ((pd.running > 0 || pd.waiting.length > 0) && Date.now() < end);
};

test("reads a Node, re-reads only what changed, forgets it on goodbye", async (t) => {
    const api = nodeApi();
    await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
    t.after(() => api.server.close());
    const port = api.server.address().port;
    const s = sink();
    const pd = new p.PeerDiscovery(s);
    pd.startedAt = Date.now() - p.START_GRACE_MS;   // the wait is over
    pd.evaluate();
    assert.equal(pd.active, true);
    assert.equal(s.queries, 1);

    pd.announced("test._nmos-node._tcp.local", "127.0.0.1", port, TXT);
    await settle(pd);
    assert.equal(api.hits.length, 6);
    const src = "p2p:127.0.0.1:" + port;
    assert.equal(s.state.nodes[api.id(1)]._sourceRegistry, src);
    assert.equal(Object.keys(s.state.senders).length, 1);

    // a new sender: the Node raises ver_snd and announces its TXT record
    api.data.senders.push({ id: api.id(6), device_id: api.id(2), label: "S2", version: "1:0" });
    api.hits.length = 0;
    pd.txtUpdated("test._nmos-node._tcp.local", { ...TXT, ver_snd: "1" });
    await settle(pd);
    assert.deepEqual(api.hits, ["/x-nmos/node/v1.3/senders"]);
    assert.equal(Object.keys(s.state.senders).length, 2);
    // only the new sender is passed on: the old one has the same version
    assert.deepEqual(s.applied.slice(-1), ["senders +" + api.id(6)]);

    // the same announcement again reads nothing
    api.hits.length = 0;
    pd.announced("test._nmos-node._tcp.local", "127.0.0.1", port, { ...TXT, ver_snd: "1" });
    await settle(pd);
    assert.deepEqual(api.hits, []);

    // a sender removed on the Node goes here too
    api.data.senders.shift();
    pd.txtUpdated("TEST._nmos-node._tcp.local.", { ...TXT, ver_snd: "2" });
    await settle(pd);
    assert.deepEqual(Object.keys(s.state.senders), [api.id(6)]);

    pd.goodbye("test._nmos-node._tcp.local");
    assert.equal(Object.values(s.state).reduce((n, m) => n + Object.keys(m).length, 0), 0);
    assert.equal(pd.status().nodes.length, 0);
    s.on = false; pd.evaluate();
});

test("a connected registry stops peer-to-peer and keeps the data for its re-sync", async (t) => {
    const api = nodeApi();
    await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
    t.after(() => api.server.close());
    const port = api.server.address().port;
    const s = sink();
    const pd = new p.PeerDiscovery(s);
    pd.startedAt = Date.now() - p.START_GRACE_MS;
    pd.evaluate();
    pd.announced("n2._nmos-node._tcp.local", "127.0.0.1", port, TXT);
    await settle(pd);
    assert.equal(Object.keys(s.state.nodes).length, 1);

    s.registry = true;
    pd.evaluate();
    assert.equal(pd.active, false);
    // kept: the registry brings its own data, and its re-sync drops the rest
    assert.equal(Object.keys(s.state.nodes).length, 1);
    // announcements are ignored now: nothing is read
    api.hits.length = 0;
    pd.announced("n2._nmos-node._tcp.local", "127.0.0.1", port, { ...TXT, ver_snd: "9" });
    await settle(pd);
    assert.deepEqual(api.hits, []);

    // registry lost a minute later: peer-to-peer still waits the longer
    // grace, counted from the loss
    const realNow = Date.now;
    Date.now = () => realNow() + 60000;
    try {
        s.registry = false;
        pd.evaluate();
        assert.equal(pd.active, false);
    } finally { Date.now = realNow; }
    s.on = false; pd.evaluate();   // clears the wait timer
});

test("switched off in Setup, what was read goes at once", async (t) => {
    const api = nodeApi();
    await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
    t.after(() => api.server.close());
    const port = api.server.address().port;
    const s = sink();
    s.local = { node: { id: "local-node" }, devices: [{ id: "local-dev" }], sources: [], flows: [], senders: [{ id: "local-snd" }] };
    const pd = new p.PeerDiscovery(s);
    pd.startedAt = Date.now() - p.START_GRACE_MS;
    pd.evaluate();
    // our own virtual Node is fed in directly
    assert.equal(s.state.senders["local-snd"]._sourceRegistry, p.LOCAL_SOURCE);
    pd.announced("n3._nmos-node._tcp.local", "127.0.0.1", port, TXT);
    await settle(pd);
    s.on = false;
    pd.evaluate();
    assert.equal(pd.active, false);
    assert.equal(Object.values(s.state).reduce((n, m) => n + Object.keys(m).length, 0), 0);
});

test("a Node that withdraws its ver_ records is forgotten", async (t) => {
    const api = nodeApi();
    await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
    t.after(() => api.server.close());
    const port = api.server.address().port;
    const s = sink();
    const pd = new p.PeerDiscovery(s);
    pd.startedAt = Date.now() - p.START_GRACE_MS;
    pd.evaluate();
    pd.announced("n4._nmos-node._tcp.local", "127.0.0.1", port, TXT);
    await settle(pd);
    pd.announced("n4._nmos-node._tcp.local", "127.0.0.1", port, { api_ver: "v1.3", api_proto: "http", api_auth: "false" });
    assert.equal(Object.keys(s.state.nodes).length, 0);
    s.on = false; pd.evaluate();
});
