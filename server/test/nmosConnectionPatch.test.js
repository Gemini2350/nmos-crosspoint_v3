// Run with `npm test`, after `npm run build`: exercises the compiled helpers.
const test = require("node:test");
const assert = require("node:assert/strict");
const p = require("../dist/lib/nmosConnectionPatch");

const flow = "11111111-2222-4333-8444-555555555555";
const domain = "6f1c2a3b-4d5e-4f60-8a71-b2c3d4e5f607";

test("the newest Connection API version a device offers is used", () => {
    const controls = [
        { type: "urn:x-nmos:control:sr-ctrl/v1.1", href: "http://d/x-nmos/connection/v1.1/" },
        { type: "urn:x-nmos:control:sr-ctrl/v1.2", href: "http://d/x-nmos/connection/v1.2/" },
        { type: "urn:x-nmos:control:manifest-base/v1.3", href: "http://d/m/" },
    ];
    assert.deepEqual(p.selectControlHrefs(controls), [{ href: "http://d/x-nmos/connection/v1.2/", version: "v1.2" }]);
    assert.deepEqual(p.selectControlHrefs(controls.slice(0, 1)), [{ href: "http://d/x-nmos/connection/v1.1/", version: "v1.1" }]);
    assert.deepEqual(p.selectControlHrefs([]), []);
});

test("transports map to the names the crosspoint uses", () => {
    assert.equal(p.transportKind("urn:x-nmos:transport:mxl"), "mxl");
    assert.equal(p.transportKind("urn:x-nmos:transport:rtp.mcast"), "rtp.mcast");
    assert.equal(p.transportKind("urn:x-nmos:transport:somethingelse"), "");
});

test("an MXL sender's flow and domain come from its active parameters", () => {
    const ep = p.mxlEndpointFromActive({ transport_params: [{ mxl_flow_id: flow, mxl_domain_id: domain }] });
    assert.deepEqual(ep, { flowId: flow, domainId: domain });
    assert.throws(() => p.mxlEndpointFromActive({ transport_params: [{ mxl_flow_id: null, mxl_domain_id: domain }] }), /mxl_flow_id/);
    assert.throws(() => p.mxlEndpointFromActive({ transport_params: [{ mxl_flow_id: flow, mxl_domain_id: null }] }), /mxl_domain_id/);
    assert.throws(() => p.mxlEndpointFromActive({ transport_params: [{ mxl_flow_id: "auto", mxl_domain_id: domain }] }), /mxl_flow_id/);
});

test("an MXL receiver is patched with flow and domain and no transport file", () => {
    const patch = p.buildMxlReceiverPatch("snd", { flowId: flow, domainId: domain },
        [{ mxl_domain_id: { enum: [domain] }, mxl_flow_id: {} }]);
    assert.deepEqual(patch, {
        sender_id: "snd",
        master_enable: true,
        activation: { mode: "activate_immediate" },
        transport_params: [{ mxl_flow_id: flow, mxl_domain_id: domain }],
    });
    assert.equal("transport_file" in patch, false);
});

test("a receiver that cannot reach the sender's domain is staged with domain auto", () => {
    // BCP-007-03: flows may be replicated across domains; the receiver then
    // looks for the flow id in the domains it has.
    const patch = p.buildMxlReceiverPatch("snd", { flowId: flow, domainId: domain },
        [{ mxl_domain_id: { enum: ["0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d"] } }]);
    assert.deepEqual(patch.transport_params, [{ mxl_flow_id: flow, mxl_domain_id: "auto" }]);
    // No enum is no restriction: the sender's domain is used.
    assert.equal(p.buildMxlReceiverPatch("snd", { flowId: flow, domainId: domain }, [{ mxl_domain_id: {} }]).transport_params[0].mxl_domain_id, domain);
    assert.equal(p.buildMxlReceiverPatch("snd", { flowId: flow, domainId: domain }, null).transport_params[0].mxl_domain_id, domain);
});

test("disconnecting an MXL receiver switches it off", () => {
    assert.deepEqual(p.buildMxlDisconnectPatch(), {
        sender_id: null, master_enable: false, activation: { mode: "activate_immediate" },
    });
});

test("RTP legs follow the SDP and surplus legs are switched off", () => {
    const legs = [{ multicast_ip: "239.1.1.1", destination_port: 5004, source_ip: "192.0.2.1" }];
    assert.deepEqual(p.buildRtpTransportParams(2, legs, false), [
        { multicast_ip: "239.1.1.1", destination_port: 5004, rtp_enabled: true, source_ip: "192.0.2.1" },
        { rtp_enabled: false },
    ]);
    assert.deepEqual(p.buildRtpTransportParams(2, legs, true), [{ rtp_enabled: false }, { rtp_enabled: false }]);
});

test("a control that cannot be reached is skipped, a device's answer is not", () => {
    // A node advertises one API under several hrefs; one that does not resolve
    // or refuses the connection says nothing about the next.
    for (const code of ["ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED"]) {
        assert.equal(p.tryNextControl({ code }), true, code);
    }
    // The device answered: that is its verdict on the request, the same
    // behind every href.
    assert.equal(p.tryNextControl({ code: "ERR_BAD_REQUEST", response: { status: 400 } }), false);
    assert.equal(p.tryNextControl({ code: "ERR_BAD_RESPONSE", response: { status: 500 } }), false);
    assert.equal(p.tryNextControl({ response: { status: 404 } }), false);
});

test("switching a non-RTP sender on or off sends no RTP parameters", () => {
    // rtp_enabled is outside an MXL sender's constraints; the device answers 400.
    const patch = p.buildSenderEnablePatch(p.TRANSPORT_MXL, 1, false);
    assert.equal(patch.master_enable, true);
    assert.equal(patch.transport_params, undefined);
    assert.equal(p.buildSenderEnablePatch(p.TRANSPORT_MXL, 2, true).master_enable, false);
    for (const t of ["urn:x-nmos:transport:websocket", "urn:x-nmos:transport:mqtt", "urn:x-example:unknown"]) {
        assert.equal(p.buildSenderEnablePatch(t, 1, false).transport_params, undefined, t);
    }
});

test("switching an RTP sender on sets rtp_enabled on every leg", () => {
    assert.deepEqual(p.buildSenderEnablePatch("urn:x-nmos:transport:rtp.mcast", 2, false).transport_params,
        [{ rtp_enabled: true }, { rtp_enabled: true }]);
    assert.deepEqual(p.buildSenderEnablePatch("urn:x-nmos:transport:rtp.ucast", 1, false).transport_params,
        [{ rtp_enabled: true }]);
});

test("the number of legs unknown: no transport_params rather than a wrong number", () => {
    assert.equal(p.buildSenderEnablePatch("urn:x-nmos:transport:rtp", 0, false).transport_params, undefined);
});

test("switching a sender off is master_enable alone, the legs stay as they are", () => {
    const patch = p.buildSenderEnablePatch("urn:x-nmos:transport:rtp.mcast", 2, true);
    assert.equal(patch.master_enable, false);
    assert.equal(patch.transport_params, undefined);
});

test("the legs of a PATCH are those of IS-05, not of IS-04 interface_bindings", () => {
    const active = (n) => ({ transport_params: Array.from({ length: n }, () => ({})) });
    assert.equal(p.legCountOf(active(2), ["en20"]), 2);
    assert.equal(p.legCountOf(active(1), ["a", "b"]), 1);
    assert.equal(p.legCountOf(undefined, ["a", "b"]), 2);
    assert.equal(p.legCountOf({ transport_params: [] }, ["a"]), 1);
    assert.equal(p.legCountOf(null, null), 0);
    assert.equal(p.legCountOf([{}, {}], ["en20"]), 2);   // /constraints
    assert.equal(p.legCountOf([], ["a"]), 1);
});

test("only RTP multicast senders take a multicast lease", () => {
    assert.equal(p.usesMulticastLease({ transport: "urn:x-nmos:transport:rtp.mcast" }), true);
    assert.equal(p.usesMulticastLease({ transport: "urn:x-nmos:transport:rtp" }), true);
    assert.equal(p.usesMulticastLease({ transport: "urn:x-nmos:transport:rtp.ucast" }), false);
    assert.equal(p.usesMulticastLease({ transport: p.TRANSPORT_MXL }), false);
    assert.equal(p.usesMulticastLease({ transport: "urn:x-nmos:transport:websocket" }), false);
    assert.equal(p.usesMulticastLease({}), false);
    assert.equal(p.usesMulticastLease(null), false);
});

test("only RTP senders have a destination to set", () => {
    assert.equal(p.hasRtpDestination({ transport: "urn:x-nmos:transport:rtp.ucast" }), true);
    assert.equal(p.hasRtpDestination({ transport: "urn:x-nmos:transport:rtp.mcast" }), true);
    assert.equal(p.hasRtpDestination({ transport: p.TRANSPORT_MXL }), false);
    assert.equal(p.hasRtpDestination(undefined), false);
});

test("a device that says 200 but keeps master_enable did not switch", () => {
    assert.equal(p.masterEnableRefused(false, { master_enable: false }), "");
    assert.equal(p.masterEnableRefused(true, { master_enable: true }), "");
    assert.match(p.masterEnableRefused(false, { master_enable: true }), /still true/);
    for (const r of [undefined, null, {}, { master_enable: null }]) assert.equal(p.masterEnableRefused(false, r), "");
});
