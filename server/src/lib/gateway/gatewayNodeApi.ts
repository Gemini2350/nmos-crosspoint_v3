/*
 * The Node API (IS-04 v1.3) and Connection API (IS-05 v1.0 and v1.1) of one
 * gateway, on the gateway's own port. Read-only for everything but the
 * PATCH on a sender's /staged, which is answered as stagedPatchAnswer says:
 * a mirror follows its original and is not changed from here.
 */

import { pinnedConstraints, stagedPatchAnswer } from "./gatewayModel";

const express = require("express");
const http = require("http");

export interface ServedResources {
    node: any;
    devices: any[];
    sources: any[];
    flows: any[];
    senders: any[];
    sdp: { [id: string]: string };
    active: { [id: string]: any };
}

export class GatewayNodeApi {
    private server: any = null;

    constructor(private get: () => ServedResources | null, private tai: () => string) {}

    private app(): any {
        const app = express();
        const json = (res: any, body: any, status = 200) => res.status(status).json(body);
        const notFound = (res: any, what: string) => json(res, { code: 404, error: what + " not found", debug: null }, 404);
        const r = () => this.get();

        app.use((req: any, res: any, next: any) => {
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.setHeader("Access-Control-Allow-Methods", "GET, PATCH, POST, OPTIONS");
            res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
            if (req.method === "OPTIONS") return res.status(200).end();
            next();
        });
        app.use(express.json({ limit: "256kb" }));

        // ----- IS-04 Node API v1.3 -----
        app.get("/", (_q: any, res: any) => json(res, ["x-nmos/"]));
        app.get("/x-nmos", (_q: any, res: any) => json(res, ["node/", "connection/"]));
        app.get("/x-nmos/node", (_q: any, res: any) => json(res, ["v1.3/"]));
        app.get("/x-nmos/node/v1.3", (_q: any, res: any) => json(res, ["self/", "devices/", "sources/", "flows/", "senders/", "receivers/"]));
        app.get("/x-nmos/node/v1.3/self", (_q: any, res: any) => { const x = r(); x?.node ? json(res, x.node) : notFound(res, "Node"); });
        for (const kind of ["devices", "sources", "flows", "senders"]) {
            app.get("/x-nmos/node/v1.3/" + kind, (_q: any, res: any) => json(res, (r() as any)?.[kind] || []));
            app.get("/x-nmos/node/v1.3/" + kind + "/:id", (q: any, res: any) => {
                const hit = ((r() as any)?.[kind] || []).find((x: any) => x.id === q.params.id);
                hit ? json(res, hit) : notFound(res, kind.slice(0, -1));
            });
        }
        app.get("/x-nmos/node/v1.3/receivers", (_q: any, res: any) => json(res, []));
        app.get("/x-nmos/node/v1.3/receivers/:id", (_q: any, res: any) => notFound(res, "Receiver"));

        // ----- IS-05 v1.0 and v1.1 -----
        app.get("/x-nmos/connection", (_q: any, res: any) => json(res, ["v1.0/", "v1.1/"]));
        for (const v of ["v1.0", "v1.1"]) {
            const base = "/x-nmos/connection/" + v;
            const sender = (id: string) => (r()?.senders || []).find((s: any) => s.id === id);
            app.get(base, (_q: any, res: any) => json(res, ["bulk/", "single/"]));
            app.get(base + "/single", (_q: any, res: any) => json(res, ["senders/", "receivers/"]));
            app.get(base + "/single/receivers", (_q: any, res: any) => json(res, []));
            app.get(base + "/single/senders", (_q: any, res: any) => json(res, (r()?.senders || []).map((s: any) => s.id + "/")));
            app.get(base + "/single/senders/:id", (q: any, res: any) => {
                if (!sender(q.params.id)) return notFound(res, "Sender");
                json(res, ["constraints/", "staged/", "active/", "transportfile/"].concat(v === "v1.1" ? ["transporttype/"] : []));
            });
            app.get(base + "/single/senders/:id/constraints", (q: any, res: any) => {
                if (!sender(q.params.id)) return notFound(res, "Sender");
                json(res, pinnedConstraints(r()?.active[q.params.id]));
            });
            const current = (q: any, res: any) => {
                if (!sender(q.params.id)) return notFound(res, "Sender");
                json(res, r()?.active[q.params.id]);
            };
            app.get(base + "/single/senders/:id/staged", current);
            app.get(base + "/single/senders/:id/active", current);
            app.get(base + "/single/senders/:id/transportfile", (q: any, res: any) => {
                if (!sender(q.params.id)) return notFound(res, "Sender");
                const sdp = r()?.sdp[q.params.id];
                if (!sdp) return notFound(res, "Transport file");
                res.status(200).type("application/sdp").send(sdp);
            });
            if (v === "v1.1") {
                app.get(base + "/single/senders/:id/transporttype", (q: any, res: any) => {
                    const s = sender(q.params.id);
                    s ? json(res, s.transport) : notFound(res, "Sender");
                });
            }
            app.patch(base + "/single/senders/:id/staged", (q: any, res: any) => {
                if (!sender(q.params.id)) return notFound(res, "Sender");
                const a = stagedPatchAnswer(r()?.active[q.params.id], q.body, this.tai());
                json(res, a.body, a.status);
            });
            app.get(base + "/bulk", (_q: any, res: any) => json(res, ["senders/", "receivers/"]));
            app.post(base + "/bulk/senders", (q: any, res: any) => {
                if (!Array.isArray(q.body)) return json(res, { code: 400, error: "The request is not a JSON array.", debug: null }, 400);
                json(res, q.body.map((item: any) => {
                    const id = item?.id;
                    if (!sender(id)) return { id, code: 404, error: "Sender not found" };
                    const a = stagedPatchAnswer(r()?.active[id], item.params, this.tai());
                    return a.status === 200 ? { id, code: 200 } : { id, code: a.status, error: a.body.error };
                }));
            });
            app.post(base + "/bulk/receivers", (q: any, res: any) =>
                json(res, (Array.isArray(q.body) ? q.body : []).map((item: any) => ({ id: item?.id, code: 404, error: "Receiver not found" }))));
        }
        app.use((_q: any, res: any) => notFound(res, "Resource"));
        // A body that is not JSON: 400, as IS-05 says for a request off the schema.
        app.use((e: any, _q: any, res: any, _n: any) => json(res, { code: 400, error: "Bad request: " + (e?.message || e), debug: null }, 400));
        return app;
    }

    /** Listen; resolves once listening, rejects with the error (port taken). */
    listen(port: number, address: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const server = http.createServer(this.app());
            server.once("error", (e: any) => reject(e));
            server.listen(port, address, () => { this.server = server; resolve(); });
        });
    }

    close(): Promise<void> {
        const s = this.server;
        this.server = null;
        return new Promise((resolve) => { if (!s) return resolve(); s.close(() => resolve()); if (typeof s.closeAllConnections === "function") s.closeAllConnections(); });
    }
}
