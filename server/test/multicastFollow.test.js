// A sender whose format changes moves into the pool its new bitrate calls
// for, up and down; the first bitrate only records, an unknown one moves
// nothing, a hand-set or kept address stays, a full pool keeps the lease.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "follow-"));
process.chdir(dir);
const { MulticastLeaseManager } = require(path.join(__dirname, "../dist/lib/multicastLeaseManager.js"));

let rates = {};
function manager(small = "239.20.0.0/24", enabled = true) {
    fs.rmSync(path.join(dir, "state"), { recursive: true, force: true });
    rates = {};
    const m = new MulticastLeaseManager({ autoMulticast: { enabled }, multicastRange: "239.10.0.0/24",
        multicastPools: [{ maxMbps: 5, range: small }] });
    m.setBitrateProvider((id) => rates[id] === undefined ? undefined : (rates[id] === null ? { v: 0, hint: "unknown" } : { v: rates[id], hint: "" }));
    return m;
}
const audio = (senderId) => ({ senderId, mediaType: "audio/L24", channels: 2, isActive: true });
const inPool = (ip, prefix) => ip.startsWith(prefix);

test("the first known bitrate only records its pool", () => {
    const m = manager();
    rates.a = 3;
    m.ensureLease(audio("a"));
    assert.deepEqual(m.bitrateMoves(), []);
    assert.deepEqual(m.bitrateMoves(), []);
});

test("a format change moves the lease up, and back down", () => {
    const m = manager();
    rates.a = 3;
    const first = { ...m.ensureLease(audio("a")) };   // the lease itself moves
    assert.ok(inPool(first.primaryIp, "239.20."));
    m.bitrateMoves();
    rates.a = 40;                                   // 2 ch → 32 ch
    assert.deepEqual(m.bitrateMoves(), ["a"]);
    assert.deepEqual(m.bitrateMoves(), []);         // reported once
    const up = m.moveToPool("a");
    assert.equal(up.from, first.primaryIp + " / " + first.secondaryIp);
    const big = m.getLease("a");
    assert.ok(inPool(big.primaryIp, "239.10."), big.primaryIp);
    // the old pair is held by nobody any more
    assert.ok(!Object.values(m.getAllLeases()).some((l) => l.primaryIp === first.primaryIp || l.secondaryIp === first.secondaryIp));
    rates.b = 3;
    m.ensureLease(audio("b"));
    rates.a = 3;
    assert.deepEqual(m.bitrateMoves(), ["a"]);
    assert.ok(m.moveToPool("a"));
    assert.ok(inPool(m.getLease("a").primaryIp, "239.20."));
    const all = Object.values(m.getAllLeases()).flatMap((l) => [l.primaryIp, l.secondaryIp]);
    assert.equal(new Set(all).size, all.length);
});

test("a format that changes back before the move moves nothing", () => {
    const m = manager();
    rates.a = 3;
    const first = m.ensureLease(audio("a"));
    m.bitrateMoves();
    rates.a = 40;
    assert.deepEqual(m.bitrateMoves(), ["a"]);
    rates.a = 3;                                    // within the settle time
    assert.equal(m.moveToPool("a"), null);
    assert.equal(m.getLease("a").primaryIp, first.primaryIp);
});

test("an unknown bitrate neither moves nor forgets the last one", () => {
    const m = manager();
    rates.a = 3;
    m.ensureLease(audio("a"));
    m.bitrateMoves();
    rates.a = null;
    assert.deepEqual(m.bitrateMoves(), []);
    assert.equal(m.moveToPool("a"), null);
    rates.a = 3;
    assert.deepEqual(m.bitrateMoves(), []);
    rates.a = 40;
    assert.deepEqual(m.bitrateMoves(), ["a"]);
});

test("an address set by hand stays where it is", () => {
    const m = manager();
    rates.a = 3;
    m.ensureLease(audio("a"));
    m.bitrateMoves();
    m.recordManualEdit("a", 0, "239.20.0.99");
    rates.a = 40;
    assert.deepEqual(m.bitrateMoves(), []);
    assert.equal(m.moveToPool("a"), null);
});

test("a lease outside every pool (kept from before) stays", () => {
    const m = manager();
    rates.a = 3;
    m.adoptLease({ senderId: "a", mediaType: "audio/L24", channels: 2, primaryIp: "239.77.0.1", secondaryIp: "239.77.0.2" });
    m.bitrateMoves();
    rates.a = 40;
    assert.deepEqual(m.bitrateMoves(), []);
    assert.equal(m.getLease("a").primaryIp, "239.77.0.1");
});

test("a full pool keeps the lease as it is", () => {
    const m = manager("239.20.0.0/30");             // one pair: .1/.2
    rates.a = 40; rates.b = 3;
    const a = m.ensureLease(audio("a"));            // default pool
    m.ensureLease(audio("b"));                      // takes the only small pair
    m.bitrateMoves();
    rates.a = 3;
    assert.deepEqual(m.bitrateMoves(), ["a"]);
    assert.equal(m.moveToPool("a"), null);
    assert.equal(m.getLease("a").primaryIp, a.primaryIp);
});

test("nothing moves while Multicast DHCP is off", () => {
    const m = manager("239.20.0.0/24", true);
    rates.a = 3;
    m.ensureLease(audio("a"));
    m.bitrateMoves();
    m.setSettings({ autoMulticast: { enabled: false }, multicastRange: "239.10.0.0/24", multicastPools: [{ maxMbps: 5, range: "239.20.0.0/24" }] });
    rates.a = 40;
    assert.deepEqual(m.bitrateMoves(), []);
    assert.equal(m.moveToPool("a"), null);
});
