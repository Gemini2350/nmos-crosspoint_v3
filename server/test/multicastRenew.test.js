// "0.0.0.0" as a sender's multicast: its pair goes back, a new one is drawn.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-"));
process.chdir(dir);   // the manager keeps ./state/multicastLeases.json
const { MulticastLeaseManager, RENEW_ADDRESS } = require(path.join(__dirname, "../dist/lib/multicastLeaseManager.js"));

function manager(cidr) {
    fs.rmSync(path.join(dir, "state"), { recursive: true, force: true });
    const m = new MulticastLeaseManager({ autoMulticast: { enabled: true }, multicastRange: cidr });
    m.setBitrateProvider(() => ({ v: 3, hint: "" }));
    return m;
}
const audio = (senderId) => ({ senderId, mediaType: "audio/L24", channels: 2, isActive: true });

test("the renew address is 0.0.0.0", () => {
    assert.equal(RENEW_ADDRESS, "0.0.0.0");
});

test("a renewed sender gets another pair, its manual address is gone", () => {
    const m = manager("239.10.0.0/24");
    const first = m.ensureLease(audio("a"));
    m.recordManualEdit("a", 1, "239.99.0.9");
    assert.equal(m.getEffectiveIp("a", 1), "239.99.0.9");
    const old = m.renewLease("a");
    assert.equal(old.primaryIp, first.primaryIp);
    assert.equal(m.getLease("a"), null);
    const next = m.ensureLease(audio("a"));
    assert.notEqual(next.primaryIp, first.primaryIp);
    assert.equal(m.getEffectiveIp("a", 1), next.secondaryIp);
    // The old pair is free again for others.
    m.ensureLease(audio("b"));
    const all = Object.values(m.getAllLeases()).map((l) => l.primaryIp);
    assert.equal(new Set(all).size, all.length);
});

test("the old pair comes back when the pool has no other", () => {
    const m = manager("239.10.0.0/30");   // .1/.2 is the only pair
    const first = m.ensureLease(audio("a"));
    assert.equal(first.primaryIp, "239.10.0.1");
    m.renewLease("a");
    assert.equal(m.ensureLease(audio("a")).primaryIp, "239.10.0.1");
});

test("renewing a sender without a lease changes nothing", () => {
    const m = manager("239.10.0.0/24");
    assert.equal(m.renewLease("nobody"), null);
});
