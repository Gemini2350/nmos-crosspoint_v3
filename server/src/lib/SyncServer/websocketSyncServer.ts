/* 
    NMOS Crosspoint
    Copyright (C) 2021 Johannes Grieb
*/

import * as cluster from "cluster";
import * as WebSocket from "ws";
import * as http from "http";

var path = require("path");

// Request headers up to this size are served, larger ones get 431. A browser
// sends every cookie set for the parent domain with each request, which can
// pass Node's 16 KiB default.
const MAX_HEADER_BYTES = 64 * 1024;

const express = require("express");

import { WebsocketClient } from "./websocketClient";
import { SyncObject } from "./syncObject";
import { SyncLog } from "../syncLog";
import { Identity } from "../oidc";
import { ANY_ADDRESS, isAnyAddress } from "../listenAddress";

// Permissions that exist without being written into users.json. "admin":
// read and write for the group admin only (the single sign-on settings).
// A users.json that defines one of these names wins.
const BUILTIN_PERMISSIONS: { [name:string]: any } = {
    admin: {
        allowRead:  { users: [], groups: ["admin"] },
        allowWrite: { users: [], groups: ["admin"] },
        denyRead:   { users: [], groups: [] },
        denyWrite:  { users: [], groups: [] },
    },
};

interface SyncObjectList {
    [key: string]: SyncObject;
}

export class WebsocketSyncServer {
    /**
     * Initialise the server. `beforeCatchAll` runs after static asset
     * middleware but before the SPA-fallback `/*` handler, so external
     * modules (NmosNodeApi for `/x-nmos/...`, etc.) can register their own
     * Express routes without being shadowed by the index.html fallback.
     */
    public static init(address:string, port:number, beforeCatchAll?: (app:any)=>void) {
        WebsocketSyncServer.instance = new WebsocketSyncServer(address,port,beforeCatchAll);
    }

    authData:any = {
        "users":[],
        "permissions":{
            "global":{
                "allowRead":{"users":[],"groups":[]},
                "allowWrite":{"users":[],"groups":[]},
                "denyRead":{"users":[],"groups":[]},
                "denyWrite":{"users":[],"groups":[]}
            }
        }
    }
    public relaodAuthData(data:any){
        this.authData = data;
    }

    // Single sign-on: who a WebSocket upgrade request is signed in as, and
    // the label of the sign-in button. Both stay null without OIDC.
    public identify: ((request:any) => Identity | null) | null = null;
    public oidcLogin: { label: string } | null = null;

    /** Closes the sync connections `match` picks; their clients reconnect. */
    public closeClients(match: (client: WebsocketClient) => boolean) {
        for (const client of [...this.clientList]) {
            if (match(client)) client.close();
        }
    }

    private static instance: WebsocketSyncServer;

    private server: any;
    /** The HTTP server the app and the WebSocket upgrades are served by. */
    public httpServer: http.Server;

    public static getInstance(): WebsocketSyncServer {
        if (!WebsocketSyncServer.instance) {
            return null;
        }
        return WebsocketSyncServer.instance;
    }
    private wss: WebSocket.Server = null;

    // TODO client List Cleanup on closed
    private clientList: WebsocketClient[] = [];

    private routeList = {};
    private syncObjectList: SyncObjectList = {};

    public addRoute(method, route, permission, func) {
        this.routeList[method + "_" + route] = {func,permission};
    }
    public request(message, client: WebsocketClient) {
        return new Promise((resolve, reject) => {
            let route = message.route.split("/");
            let routeBase = route[0];
            let query = route.splice(1);
            if (this.routeList.hasOwnProperty(message.method + "_" + routeBase)) {
                // TODO Check Permission
                if(this.checkPermission(client.user, this.routeList[message.method + "_" + routeBase].permission, (message.method =="GET" ? false:true), client.groups)){
                    this.routeList[message.method + "_" + routeBase].func(client, query, message.data)
                    .then((data) => {
                        resolve({
                            type: "response",
                            method: message.method,
                            id: message.id,
                            status: data["status"] ? data["status"] : 200,
                            message: data["message"] ? data["message"] : "ok",
                            data: data["data"] ? data["data"] : {},
                        });
                    })
                    .catch((error) => {
                        reject({
                            type: "response",
                            method: message.method,
                            id: message.id,
                            status: error["status"] ? error["status"] : 404,
                            message: error["message"] ? error["message"] : "not found",
                            error: error["error"] ? error["error"] : {},
                        });
                    });
                }else{
                    reject({
                        type: "response",
                        method: message.method,
                        id: message.id,
                        status: 403,
                        message: "permission denied",
                        error:  {},
                    });
                }
                
            } else {
                // TODO Logging
                reject({
                    type: "response",
                    method: message.method,
                    id: message.id,
                    status: 404,
                    message: "not found",
                    error: {},
                });
            }
        });
    }

    public addSyncObject(route, permission, syncObject: SyncObject) {
        this.syncObjectList[route] = syncObject;
        syncObject.name = route;
        syncObject.requiredPermission = permission;
    }
    public updateSyncObject(name: string, action: string, data: any, objectId: string | number = 0) {
        if (this.syncObjectList.hasOwnProperty(name)) {
            switch (action) {
                case "reset":
                    this.syncObjectList[name].setState(data, objectId);
                    break;
                case "patch":
                    this.syncObjectList[name].patchState(data, objectId);
                    break;
            }
        } else {
            //TODO logging and response for not subscribed
        }
    }

    public subscribeSyncObject(name: string, client: WebsocketClient, objectId: string | number = 0) {
        if (this.syncObjectList.hasOwnProperty(name)) {
            if(this.checkPermission(client.user,this.syncObjectList[name].requiredPermission,false,client.groups)){
                this.syncObjectList[name].subscribe(client, objectId);
            }else{
                client.sendPermissionDenied("sync",{name,objectId});
            }
        } else {
            //TODO logging and response for not ???
        }
    }
    
    public unsubscribeSyncObject(name: string, client: WebsocketClient, objectId: string | number = 0) {
        if (this.syncObjectList.hasOwnProperty(name)) {
            this.syncObjectList[name].unsubscribe(client, objectId);
        } else {
            //TODO logging and response for not subscribed
        }
    }

    // Subscribers fired when a WS client disconnects. Used by the audio
    // monitor to tear down per-client RTC peer connections immediately
    // when the browser tab closes — otherwise the producer keeps
    // running for ~30 s until werift's DTLS keep-alives time out.
    public onClientDisconnect: ((client: WebsocketClient) => void)[] = [];

    disconnectClient(client: WebsocketClient) {
        const index = this.clientList.indexOf(client);
        if (index > -1) {
            this.clientList.splice(index, 1);
        }
        // Also drop the client from every sync channel — subscriptions used
        // to outlive the socket, so each browser reload leaked one entry per
        // channel that every future setState still serialised for.
        for (const name of Object.keys(this.syncObjectList)) {
            try { this.syncObjectList[name].unsubscribeAll(client); } catch (e) {}
        }
        for (const cb of this.onClientDisconnect) {
            try { cb(client); } catch (e) {}
        }
    }

    private constructor(address:string, port:number, beforeCatchAll?: (app:any)=>void) {
        this.wss = new WebSocket.Server({ noServer: true });
        this.wss.on("connection", (ws, request) => {

            const client = new WebsocketClient(ws, {}, this.identify ? this.identify(request) : null);
            this.clientList.push(client);
            SyncLog.log("verbose", "Server", "New Client connected", {env:client.getEnv} );
        });

        this.server = express();
        this.server.use("/*", (req, res, next) => {
            //res.setHeader("Cache-Control", "must-revalidate");
            //res.setHeader("service-worker-allowed", "/");
            next();
        });
        this.server.use("/assets/connectionWorker.js", (req, res, next) => {
            res.setHeader("service-worker-allowed", "/");
            next();
        });
        this.server.use(express.static("./public"));
        // Hook for modules that need to register routes (e.g. /x-nmos/...)
        // BEFORE the SPA-fallback below would swallow them.
        if(typeof beforeCatchAll === "function"){
            try{ beforeCatchAll(this.server); }catch(e:any){
                SyncLog.log("error", "Server", "beforeCatchAll callback failed: " + (e?.message || e));
            }
        }
        this.server.all("/*", function (req, res, next) {
            res.sendFile(path.resolve("./") + "/public/index.html");
        });

        const ls = this.httpServer = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, this.server);
        ls.on("listening", () => {
            const a:any = ls.address();
            SyncLog.log("info", "Server", "Listening to: " + (a?.address ?? address) + ":" + (a?.port ?? port));
        });
        const listen = (at:string) => ls.listen(port, at);
        ls.on("error", (e:any) => {
            // settings.server.address was ignored up to 4.94, so it can hold an
            // address this host does not have: listen everywhere as before
            // rather than not at all, and say so.
            if(e?.code === "EADDRNOTAVAIL" && !isAnyAddress(address) && ls.listening === false){
                SyncLog.log("error", "Server", "server.address " + address + " is not an address of this host. Listening on every interface (" + ANY_ADDRESS + ").");
                listen(ANY_ADDRESS);
                return;
            }
            throw e;
        });
        listen(address);

        ls.on("upgrade", (request, socket, head) => {
            // Path-registered upgrade handlers (e.g. /probe) speak their own
            // protocol and bypass the sync client handling entirely.
            try{
                const p = ("" + (request.url || "")).split("?")[0];
                const handler = this.upgradePathHandlers[p];
                if(handler){ handler(request, socket, head); return; }
            }catch(e){}
            this.wss.handleUpgrade(request, socket, head, (socket) => {
                this.wss.emit("connection", socket, request);
            });
        });
    }

    // WS upgrade handlers per URL path, registered by modules with their own
    // websocket protocol (ProbeGateway). Kept out of the sync client list.
    private upgradePathHandlers: { [path:string]: (request:any, socket:any, head:any) => void } = {};
    public addUpgradePath(path:string, handler:(request:any, socket:any, head:any)=>void){
        this.upgradePathHandlers[path] = handler;
    }


     // `ssoGroups` are the groups of a single sign-on session. Such a user is
     // matched by group only: the user lists name local users, and a name
     // from the provider must not borrow their rights.
     public checkPermission(user:string,required:string, write:boolean, ssoGroups:string[]|null = null){
        
        try{
            let permis = this.authData.permissions[required] ?? BUILTIN_PERMISSIONS[required];

            let groups = [];
            if(ssoGroups){
                groups = ssoGroups;
            }else if(user!="__noAuth"){
                groups = this.authData.users[user].groups;
            }
            const named = (list) => !ssoGroups && list.users.includes(user);

            if(write){
                if( named(permis.denyWrite) || permis.denyWrite.groups.some((v)=>groups.includes(v))){
                    return false;
                }
                if( named(permis.allowWrite) || permis.allowWrite.groups.some((v)=>groups.includes(v))){
                    return true;
                }
            }else{
                if( named(permis.denyRead) || permis.denyRead.groups.some((v)=>groups.includes(v))){
                    return false;
                }
                if( named(permis.allowRead) || permis.allowRead.groups.some((v)=>groups.includes(v))){
                    return true;
                }
            }
            
        
        }catch(e){
            console.log(e)
        }
        return false;
     }
}
