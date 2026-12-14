// Gateway devices: senders of our registry mirrored into another registry.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs"), os = require("os"), path = require("path");

const m = require("../dist/lib/gateway/gatewayModel");
const { VersionKeeper } = require("../dist/lib/gateway/gatewayVersions");
const { GatewayNodeApi } = require("../dist/lib/gateway/gatewayNodeApi");
const { GatewayRegistration } = require("../dist/lib/gateway/gatewayRegistration");
const { ALIAS_TAG } = require("../dist/lib/senderAlias");

const U = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const GW = "11111111-2222-4333-8444-555555555555";
const DEV = "66666666-7777-4888-8999-000000000000";
const SDP = "v=0\r\no=- 1 1 IN IP4 10.0.1.10\r\ns=Mic\r\nt=0 0\r\nm=audio 5004 RTP/AVP 97\r\nc=IN IP4 239.40.0.1/32\r\na=rtpmap:97 L24/48000/2\r\n";

// Our registry with one audio sender (2 legs) on a PTP-locked node.
function state() {
    return {
        nodes: { [U(1)]: { id: U(1), interfaces: [{ name: "eth0", chassis_id: "aa-aa-aa-aa-aa-00", port_id: "aa-aa-aa-aa-aa-01" }, { name: "eth1", chassis_id: "aa-aa-aa-aa-aa-00", port_id: "aa-aa-aa-aa-aa-02" }],
                            clocks: [{ name: "clk0", ref_type: "ptp", gmid: "08-00-11-ff-fe-21-e1-b0", locked: true, traceable: false, version: "IEEE1588-2008" }] } },
        devices: { [U(2)]: { id: U(2), node_id: U(1) } },
        sources: { [U(3)]: { id: U(3), format: "urn:x-nmos:format:audio", channels: [{ label: "L" }, { label: "R" }], clock_name: "clk0", description: "src" } },
        flows: { [U(4)]: { id: U(4), version: "1:0", label: "orig flow", source_id: U(3), device_id: U(2), format: "urn:x-nmos:format:audio", media_type: "audio/L24", sample_rate: { numerator: 48000, denominator: 1 }, bit_depth: 24, parents: [] } },
        senders: { [U(5)]: { id: U(5), label: "Mic 1-2", flow_id: U(4), device_id: U(2), transport: "urn:x-nmos:transport:rtp.mcast", interface_bindings: ["eth0", "eth1"], caps: {}, subscription: { active: true, receiver_id: null } },
                   [U(6)]: { id: U(6), label: "Events", flow_id: null, device_id: U(2), transport: "urn:x-nmos:transport:websocket", interface_bindings: [], subscription: { active: true } } },
        sendersManifestDetail: { [U(5)]: { _RAWSDP: SDP } },
        senderActiveData: { [U(5)]: { master_enable: true, receiver_id: null, activation: { mode: null, requested_time: null, activation_time: "5:0" },
                                      transport_params: [{ destination_ip: "239.40.0.1", destination_port: 5004, source_ip: "10.0.1.10", rtp_enabled: true }, { destination_ip: "239.40.0.2", destination_port: 5004, source_ip: "10.0.2.10", rtp_enabled: true }] } },
    };
}
function gw(extra = {}) {
    return m.normaliseGateways([{ id: GW, name: "Studio B", enabled: true, registry: { host: "10.9.9.9", port: 8010 }, port: 18299,
        devices: [{ id: DEV, name: "Bühne", senders: [{ origin: U(5), label: "Bühne Mic" }, { origin: U(6), label: "" }] }], ...extra }], () => U(99))[0];
}

test("gateway settings are cleaned up, ports checked", () => {
    let n = 100;
    const list = m.normaliseGateways([{ name: " A ", port: "18200", registry: { host: " reg ", port: "8010" }, devices: [{ senders: [{ origin: U(5) }, { origin: U(5) }, { origin: "x" }] }] }, null, "x"], () => U(n++));
    assert.equal(list.length, 1);
    assert.equal(list[0].id, U(100));
    assert.equal(list[0].name, "A");
    assert.equal(list[0].enabled, false);
    assert.deepEqual(list[0].registry, { host: "reg", port: 8010 });
    assert.equal(list[0].port, 18200);
    assert.deepEqual(list[0].devices[0].senders, [{ origin: U(5), label: "" }]);
    const a = gw(), b = { ...gw(), id: U(7), name: "Other" };
    assert.equal(m.gatewayProblem(a, 18080, [a]), "");
    assert.match(m.gatewayProblem({ ...a, port: 18080 }, 18080, [a]), /crosspoint's own/);
    assert.match(m.gatewayProblem(a, 18080, [a, b]), /used by gateway Other/);
    assert.match(m.gatewayProblem({ ...a, registry: { host: "", port: 8010 } }, 18080, [a]), /No registry address/);
});

test("mirror ids are name-based UUIDs, the same on every start", () => {
    const id = m.uuidV5(GW, "sender/x");
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(m.uuidV5(GW, "sender/x"), id);
    // RFC 4122 test vector: DNS namespace, "www.example.com"
    assert.equal(m.uuidV5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.example.com"), "2ed6657d-e927-568b-95e1-2665a8aea6a2");
    const a = m.mirrorIds(GW, DEV, U(5)), b = m.mirrorIds(GW, U(8), U(5));
    assert.notEqual(a.sender, b.sender);
    assert.equal(new Set([a.source, a.flow, a.sender]).size, 3);
});

test("a mirror copies its original, with ids, labels and the alias of its own", () => {
    const st = state();
    const r = m.buildGateway(gw(), "10.0.0.5", (o) => m.snapshotOrigin(o, st), () => null);
    const ids = m.mirrorIds(GW, DEV, U(5));
    assert.equal(r.senders.length, 1);
    const s = r.senders[0];
    assert.equal(s.id, ids.sender);
    assert.equal(s.label, "Bühne Mic");
    assert.deepEqual(s.tags, { [ALIAS_TAG]: [U(5)] });
    assert.equal(s.manifest_href, "http://10.0.0.5:18299/x-nmos/connection/v1.1/single/senders/" + ids.sender + "/transportfile");
    assert.deepEqual(s.subscription, { receiver_id: null, active: true });
    assert.equal(s.flow_id, ids.flow);
    // legs bound to the gateway Node's interfaces, carrying the original ports
    assert.deepEqual(s.interface_bindings, ["port1", "port2"]);
    assert.deepEqual(r.node.interfaces.map((i) => i.port_id), ["aa-aa-aa-aa-aa-01", "aa-aa-aa-aa-aa-02"]);
    // the original's PTP clock
    assert.equal(r.sources[0].clock_name, "clk0");
    assert.equal(r.node.clocks[0].gmid, "08-00-11-ff-fe-21-e1-b0");
    assert.equal(r.sources[0].channels.length, 2);
    const f = r.flows[0];
    assert.equal(f.source_id, ids.source);
    assert.equal(f.device_id, DEV);
    assert.equal(f.media_type, "audio/L24");
    assert.equal(f.bit_depth, 24);
    assert.equal(f.label, "Bühne Mic");
    assert.equal(r.devices[0].label, "Bühne");
    assert.equal(r.devices[0].node_id, GW);
    assert.deepEqual(r.devices[0].senders, [ids.sender]);
    assert.deepEqual(r.devices[0].controls.map((c) => c.type), ["urn:x-nmos:control:sr-ctrl/v1.1", "urn:x-nmos:control:sr-ctrl/v1.0"]);
    assert.equal(r.node.href, "http://10.0.0.5:18299/");
    assert.equal(r.node.hostname, undefined);
    assert.equal(r.sdp[ids.sender], SDP);
    assert.equal(r.active[ids.sender].transport_params[1].destination_ip, "239.40.0.2");
    // the event sender has no transport file: not mirrored
    assert.deepEqual(r.mirrors.map((x) => x.state), ["ok", "notrtp"]);
});

test("an original that is gone stays as its last known mirror, inactive", () => {
    const st = state();
    const last = m.snapshotOrigin(U(5), st);
    const r = m.buildGateway(gw(), "10.0.0.5", () => null, (o) => (o === U(5) ? last : null));
    assert.equal(r.senders.length, 1);
    assert.equal(r.senders[0].subscription.active, false);
    assert.equal(r.active[r.senders[0].id].master_enable, false);
    assert.equal(r.sdp[r.senders[0].id], SDP);
    assert.equal(r.mirrors[0].state, "offline");
    // nothing known of it at all: not registered
    const none = m.buildGateway(gw(), "10.0.0.5", () => null, () => null);
    assert.equal(none.senders.length, 0);
    assert.equal(none.mirrors[0].state, "unknown");
});

test("an original switched off without a transport file keeps the last one", () => {
    const st = state();
    const last = m.snapshotOrigin(U(5), st);
    st.senders[U(5)].subscription.active = false;
    st.senderActiveData[U(5)].master_enable = false;
    delete st.sendersManifestDetail[U(5)];
    const r = m.buildGateway(gw(), "10.0.0.5", (o) => m.snapshotOrigin(o, st), () => last);
    assert.equal(r.sdp[r.senders[0].id], SDP);
    assert.equal(r.senders[0].subscription.active, false);
    assert.equal(r.mirrors[0].state, "ok");
});

test("a mirror cannot be changed from the other side", () => {
    const active = state().senderActiveData[U(5)];
    const c = m.pinnedConstraints(active);
    assert.equal(c.length, 2);
    assert.deepEqual(c[0].destination_ip, { enum: ["239.40.0.1"] });
    const same = m.stagedPatchAnswer(active, { master_enable: true, activation: { mode: "activate_immediate" }, transport_params: [{ destination_ip: "239.40.0.1" }, {}] }, "9:0");
    assert.equal(same.status, 200);
    assert.equal(same.body.activation.activation_time, "9:0");
    assert.equal(same.body.activation.mode, null);
    assert.equal(m.stagedPatchAnswer(active, { transport_params: [{ destination_ip: "239.99.0.1" }, {}] }, "9:0").status, 400);
    assert.equal(m.stagedPatchAnswer(active, { transport_params: [{}] }, "9:0").status, 400);
    assert.equal(m.stagedPatchAnswer(active, { master_enable: false }, "9:0").status, 500);
    assert.equal(m.stagedPatchAnswer(active, { activation: { mode: "activate_scheduled_relative", requested_time: "1:0" } }, "9:0").status, 500);
    assert.equal(m.stagedPatchAnswer(active, [], "9:0").status, 400);
});

test("versions change only with the resource, and only upwards", () => {
    let t = 1000;
    const k = new VersionKeeper(() => t);
    const a = k.stamp({ id: "a", label: "x" });
    assert.equal(a.version, "1:0");
    assert.equal(k.stamp({ id: "a", label: "x", version: "0:0" }).version, "1:0");
    const b = k.stamp({ id: "a", label: "y" });                    // same millisecond
    assert.equal(b.version, "1:1");
    t = 2500;
    assert.equal(k.stamp({ id: "a", label: "z" }).version, "2:500000000");
});

function listen(server) { return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port))); }
function req(port, method, p, body) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const q = http.request({ host: "127.0.0.1", port, method, path: p, agent: false, headers: data ? { "content-type": "application/json", "content-length": data.length } : {} }, (res) => {
            let b = ""; res.on("data", (d) => b += d); res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"] || "", body: b }));
        });
        q.on("error", reject); if (data) q.write(data); q.end();
    });
}

test("the gateway's Node and Connection API serve the mirrors read-only", async (t) => {
    const st = state();
    const r = m.buildGateway(gw(), "127.0.0.1", (o) => m.snapshotOrigin(o, st), () => null);
    const k = new VersionKeeper();
    const served = { node: k.stamp(r.node), devices: r.devices.map((x) => k.stamp(x)), sources: r.sources.map((x) => k.stamp(x)), flows: r.flows.map((x) => k.stamp(x)), senders: r.senders.map((x) => k.stamp(x)), sdp: r.sdp, active: r.active };
    const api = new GatewayNodeApi(() => served, () => k.tai());
    const probe = http.createServer(); const port = await listen(probe); await new Promise((x) => probe.close(x));
    await api.listen(port, "127.0.0.1");
    t.after(() => api.close());
    const id = served.senders[0].id;
    assert.equal(JSON.parse((await req(port, "GET", "/x-nmos/node/v1.3/self")).body).id, GW);
    assert.equal(JSON.parse((await req(port, "GET", "/x-nmos/node/v1.3/senders/")).body).length, 1);
    assert.equal((await req(port, "GET", "/x-nmos/node/v1.3/senders/" + U(9))).status, 404);
    assert.deepEqual(JSON.parse((await req(port, "GET", "/x-nmos/connection/v1.1/single/senders/")).body), [id + "/"]);
    const tf = await req(port, "GET", "/x-nmos/connection/v1.1/single/senders/" + id + "/transportfile");
    assert.equal(tf.status, 200);
    assert.match(tf.type, /application\/sdp/);
    assert.equal(tf.body, SDP);
    assert.equal(JSON.parse((await req(port, "GET", "/x-nmos/connection/v1.0/single/senders/" + id + "/active")).body).master_enable, true);
    assert.equal((await req(port, "PATCH", "/x-nmos/connection/v1.1/single/senders/" + id + "/staged", { master_enable: false })).status, 500);
    assert.equal((await req(port, "PATCH", "/x-nmos/connection/v1.1/single/senders/" + id + "/staged", { transport_params: [{ destination_port: 6000 }, {}] })).status, 400);
    assert.equal((await req(port, "PATCH", "/x-nmos/connection/v1.1/single/senders/" + id + "/staged", { activation: { mode: "activate_immediate" } })).status, 200);
    const bulk = JSON.parse((await req(port, "POST", "/x-nmos/connection/v1.1/bulk/senders", [{ id, params: { master_enable: false } }, { id: U(9), params: {} }])).body);
    assert.deepEqual(bulk.map((x) => x.code), [500, 404]);
    assert.equal(JSON.parse((await req(port, "GET", "/x-nmos/connection/v1.1/single/senders/" + id + "/transporttype")).body), "urn:x-nmos:transport:rtp.mcast");
});

// A registry that records what it is told.
async function fakeRegistry() {
    const log = [];
    let known = true;
    const server = http.createServer((q, res) => {
        let b = ""; q.on("data", (d) => b += d); q.on("end", () => {
            const body = b ? JSON.parse(b) : null;
            if (q.method === "POST" && q.url.endsWith("/resource")) { log.push("POST " + body.type + " " + body.data.id + "@" + body.data.version); known = true; res.writeHead(201); return res.end("{}"); }
            if (q.method === "POST" && q.url.includes("/health/nodes/")) { log.push("HB"); res.writeHead(known ? 200 : 404); return res.end("{}"); }
            if (q.method === "DELETE") { log.push("DELETE " + q.url.split("/resource/")[1]); res.writeHead(204); return res.end(); }
            res.writeHead(404); res.end();
        });
    });
    const port = await listen(server);
    return { port, log, forget: () => { known = false; }, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); };

test("the registration posts node first, only what changed, and takes it all down", async (t) => {
    const reg = await fakeRegistry();
    t.after(() => reg.close());
    const st = state();
    const k = new VersionKeeper();
    let served = null;
    const build = () => {
        const r = m.buildGateway(gw(), "127.0.0.1", (o) => m.snapshotOrigin(o, st), () => null);
        served = { node: k.stamp(r.node), devices: r.devices.map((x) => k.stamp(x)), sources: r.sources.map((x) => k.stamp(x)), flows: r.flows.map((x) => k.stamp(x)), senders: r.senders.map((x) => k.stamp(x)), sdp: r.sdp, active: r.active };
    };
    build();
    const g = new GatewayRegistration("Studio B", "http://127.0.0.1:" + reg.port, () => served, () => {}, 100);
    g.start();
    await until(() => g.status.state === "registered");
    assert.deepEqual(reg.log.map((l) => l.split(" ")[1]), ["node", "device", "source", "flow", "sender"]);
    // the original's multicast changes: only the sender is new
    reg.log.length = 0;
    st.senders[U(5)].label = "Mic 1-2";                                   // unchanged label
    st.senderActiveData[U(5)].master_enable = false;
    build();
    g.sync();
    await until(() => reg.log.some((l) => l.startsWith("POST sender")));
    assert.deepEqual(reg.log.filter((l) => l.startsWith("POST")).map((l) => l.split(" ")[1]), ["sender"]);
    // the registry forgets the Node: everything again
    reg.log.length = 0;
    reg.forget();
    await until(() => reg.log.filter((l) => l.startsWith("POST")).length >= 5, 2000);
    assert.equal(reg.log.filter((l) => l.startsWith("POST node")).length >= 1, true);
    // a sender removed from the device is DELETEd
    reg.log.length = 0;
    st.senders[U(5)] && delete st.sendersManifestDetail[U(5)];
    served = { ...served, senders: [], sources: [], flows: [] };
    g.sync();
    await until(() => reg.log.some((l) => l.startsWith("DELETE senders")));
    assert.ok(reg.log.some((l) => l.startsWith("DELETE senders")));
    reg.log.length = 0;
    await g.stop();
    assert.ok(reg.log.includes("DELETE nodes/" + GW));
    assert.equal(g.status.state, "off");
});

test("the manager runs a gateway, follows its original and keeps it over a restart", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-"));
    const reg = await fakeRegistry();
    t.after(() => reg.close());
    const { GatewayManager } = require("../dist/lib/gateway/gatewayManager");
    const probe = http.createServer(); const port = await listen(probe); await new Promise((x) => probe.close(x));
    const settings = { server: { port: 18080 }, gateways: [{ id: GW, name: "Studio B", enabled: true, registry: { host: "127.0.0.1", port: reg.port }, port, devices: [{ id: DEV, name: "Bühne", senders: [{ origin: U(5), label: "" }] }] }] };
    const st = state();
    const mgr = new GatewayManager(settings, () => "127.0.0.1", () => "127.0.0.1", path.join(dir, "gateways.json"));
    t.after(() => mgr.stopAll());
    mgr.update(st);
    await mgr.setSettings(settings);
    await until(() => mgr.status()[0].state === "registered");
    assert.equal(mgr.status()[0].host, "127.0.0.1");
    assert.equal(mgr.status()[0].devices[0].senders[0].state, "ok");
    const sdpUrl = "/x-nmos/connection/v1.1/single/senders/" + m.mirrorIds(GW, DEV, U(5)).sender + "/transportfile";
    assert.equal((await req(port, "GET", sdpUrl)).body, SDP);
    // the original's SDP changes: the mirror follows
    st.sendersManifestDetail[U(5)]._RAWSDP = SDP.replace("239.40.0.1", "239.30.0.1");
    mgr.update(st);
    assert.match((await req(port, "GET", sdpUrl)).body, /239\.30\.0\.1/);
    // the original is gone: inactive, still there
    delete st.senders[U(5)];
    mgr.update(st);
    assert.equal(mgr.status()[0].devices[0].senders[0].state, "offline");
    assert.equal(JSON.parse((await req(port, "GET", "/x-nmos/node/v1.3/senders")).body)[0].subscription.active, false);
    await new Promise((r) => setTimeout(r, 2300));                     // the state file is written
    await mgr.stopAll();
    // a restart without the original: the mirror comes back from the file
    const mgr2 = new GatewayManager(settings, () => "127.0.0.1", () => "127.0.0.1", path.join(dir, "gateways.json"));
    t.after(() => mgr2.stopAll());
    mgr2.update(st);
    await mgr2.setSettings(settings);
    const back = JSON.parse((await req(port, "GET", "/x-nmos/node/v1.3/senders")).body);
    assert.equal(back.length, 1);
    assert.equal(back[0].subscription.active, false);
    // switched off: the Node goes at the registry
    reg.log.length = 0;
    await mgr2.setSettings({ ...settings, gateways: [{ ...settings.gateways[0], enabled: false }] });
    assert.ok(reg.log.includes("DELETE nodes/" + GW));
    assert.equal(mgr2.status()[0].state, "off");
});
