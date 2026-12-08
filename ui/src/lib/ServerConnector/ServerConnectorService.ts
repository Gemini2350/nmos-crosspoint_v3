import { applyPatch, createPatch } from 'rfc6902';
import { ReplaySubject, Observable, Subject, BehaviorSubject } from 'rxjs';

//import * as Crypto from "crypto";

import sha256 from "js-sha256"


interface ServerFeedback {
  level:"error"|"success"|"info"|"warning";
  message:string;
  data?:any
  hidden?:boolean;
  time?:number;
  id?:number;
  click?:any
}

interface Connection {
    subscription: any;
    ws: WebSocket;
}
interface ConnectionList {
    [name: string]: Connection;
}

class _ServerConnector {

    authTimeout = 3600*1000;
    closedAuthTimeout = 60*1000;

    overlayFeedback:Subject<any>;
    overlayLoading:Subject<any>;
    authRequest:Subject<any>
    overlayLoadingRefCount = 0
    overlayFeedbackNextId = 0;

    authTimer:null|any = null;

    serverRejectedOnce = false;

    overlayFeedbackList:ServerFeedback[] = [];

    public addFeedback(feedback:ServerFeedback){
      if(feedback.time == undefined){
        feedback.time = 5000
      }
      if(feedback.hidden == undefined){
        feedback.hidden = false;
      }
      if(!feedback.hasOwnProperty("data")){
        feedback.data = {type:"none"}
      }
      let id = this.overlayFeedbackNextId++;
      feedback.id = id;
      this.overlayFeedbackList.push(feedback);
      this.overlayFeedback.next(this.overlayFeedbackList);
      setTimeout(()=>{ this.dismissFeedback(id); }, feedback.time)

    }

    public dismissFeedback(id:number){
      this.overlayFeedbackList = this.overlayFeedbackList.filter((l)=>l.id != id);
      this.overlayFeedback.next(this.overlayFeedbackList);
    }

    public startLoad(){
      this.overlayLoadingRefCount++;
      if(this.overlayLoadingRefCount > 0){
        this.overlayLoading.next(true);
      }else{
        this.overlayLoading.next(false);
      }
    }
    public endLoad(){
      this.overlayLoadingRefCount--;
      if(this.overlayLoadingRefCount < 0){
        this.overlayLoadingRefCount = 0;
      }
      if(this.overlayLoadingRefCount > 0){
        this.overlayLoading.next(true);
      }else{
        this.overlayLoading.next(false);
      }
    }




    private syncList: any = {};
    private requestPromises:any = {};
    
    states:any = {};


    connectionState:Subject<string> ;
    public connectionStateTrigger(){
      if(this.connected){
        this.connectionState.next("connected");
      }else{
        this.connectionState.next("disconnected");
      }

    }
    
    ws: WebSocket | null = null;
    wsUrl: string = '';
    error = '';
    connected = false;
    requestId = 0;
    reconnectTime = 1;
    reconnectTimeout: any = null;
    pingInterval: any = null;
    pingLastTime = 0;
    pingRoundtrip = -1;
    // Heartbeat liveness check. Every outgoing ping sets pingPendingSince;
    // every incoming pong clears it. If pingPendingSince stays set past
    // pingTimeoutMs, the socket is presumed dead and we force-close so the
    // existing reconnect path fires (an idle TCP can otherwise sit for
    // minutes before the browser surfaces the FIN).
    pingPendingSince = 0;
    pingTimeoutMs = 25000;
    pingIntervalMs = 10000;

    loading = 0;

    authSeed = "";
    user = "__noAuth";
    pass:string|null = "";
    lastUsername:string|null = "";
    // Label of the single sign-on button; "" when the server offers none.
    oidcLabel = "";
    // This connection is signed in by a single sign-on session.
    oidcSession = false;

    public resetAuthTimer (){
      if(this.authTimer){
        clearTimeout(this.authTimer);
      }
      this.authTimer = setTimeout(()=>{
        // A single sign-on session ends on the server.
        if(this.oidcSession) return;
        this.localLogout()
        console.error("closing logout")
        this.authTimer = null;
      }, this.authTimeout );
    }

    worker:any;
    constructor (){

      setInterval(()=>{
        
        try{
          if(this.serverRejectedOnce && !this.oidcSession){
            let pass:any = localStorage.getItem("nmoscrosspoint_pass");
            if(pass){
              pass = JSON.parse(pass);
              if(pass.logout){
                this.localLogout();
                return;
              }else if(this.pass == "" && pass.time > (new Date().getTime() - this.closedAuthTimeout)){
                this.pass = pass.pass;
                this.sendAuth();
              }
            }else{
              
            }
          }
        }catch(e){
          this.pass = "";
          this.localLogout();
          return;
        }

        if(this.pass){
          localStorage.setItem("nmoscrosspoint_pass",JSON.stringify({pass:this.pass,logout:false,time:new Date().getTime()}));
        }

      },this.closedAuthTimeout/4)
      

      
       
      this.resetAuthTimer();
      try{
        this.lastUsername = localStorage.getItem("nmoscrosspoint_lastUsername");
        if(!this.lastUsername){
          this.lastUsername = "";
        }
      }catch(e){}

      try{
        let pass:any = localStorage.getItem("nmoscrosspoint_pass");
        if(pass){
          pass = JSON.parse(pass);
          if(pass.time > (new Date().getTime() - this.closedAuthTimeout)){
            this.pass = pass.pass;
          }else{
            this.pass = "";
            localStorage.removeItem("nmoscrosspoint_pass");
          }
          
        }else{
          this.pass = "";
        }
      }catch(e){
        this.pass = "";
      }

      this.overlayFeedback = new Subject<any>();
      this.overlayLoading = new Subject<any>();
      this.authRequest = new Subject<any>();

      this.overlayFeedback.next(this.overlayFeedbackList);

      this.authRequest.next({request:false,username:this.lastUsername, denied:false, authDone:false});

      this.connectionState = new Subject<string>();

      this.disconnect();

      // location.protocol carries its trailing colon, and location.host
      // already omits a default port.
      this.wsUrl = (window.location.protocol == 'https:' ? 'wss://' : 'ws://') +
          window.location.host + '/sync/';

      setTimeout(()=>{
        this.connect();
      },10)

      // Suspended-tab recovery. Browsers freeze timers and sockets in
      // background tabs: coming back to a long-idle tab, the dead socket
      // would only be noticed after the regular ping timeout (25s) and the
      // reconnect would then sit in the accumulated backoff (up to 60s) —
      // a minute of spinner that looks like the server is in "standby".
      // On becoming visible (or the network coming back) probe the
      // connection immediately with a short deadline and skip the backoff.
      try{
        document.addEventListener("visibilitychange", ()=>{
          if(document.visibilityState === "visible"){ this.verifyConnectionNow(); }
        });
        window.addEventListener("online", ()=>{ this.verifyConnectionNow(); });
      }catch(e){}

      // Auto-Take is enabled by default. Only honour an explicit "false"
      // that the user has previously stored via the UI toggle.
      let mode = localStorage.getItem("nmos_crosspoint_auto_take");
      if(mode == "false"){
          this.autoTake = false;
      }
    }

    public autoTake = true;
    public setAutoTake(mode:boolean){
      this.autoTake = mode;
      localStorage.setItem("nmos_crosspoint_auto_take", (mode ? "true":"false"));
    }
    public triggerGlobalTake(){

    }

    private resendSync(){
      for(let s in this.syncList){
        this.subscribeSync(this.syncList[s].channel, this.syncList[s].objectId);
      }
    }

    private disconnect() {
        if (this.ws) {
          try {
            console.error("closing")
            this.ws.close();
          } catch (e) {}
        }
      }

      /** Immediate liveness check after tab-resume / network-online.
       *  Dead or half-open sockets are detected within ~3s instead of the
       *  regular 25s ping timeout, and a pending reconnect backoff is
       *  cut short so the page is live again within a few seconds. */
      private verifyConnectionNow() {
        this.reconnectTime = 1;
        if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
          if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
          }
          this.connect();
          return;
        }
        if (this.ws.readyState !== WebSocket.OPEN) {
          // CONNECTING or CLOSING — let that attempt finish; the backoff
          // for the follow-up round has been reset above.
          return;
        }
        // Socket claims OPEN, but after a freeze it may be half-dead.
        // Probe with a short deadline; a close here re-enters the normal
        // reconnect path with the backoff already reset.
        this.pingLastTime = Date.now();
        if (this.pingPendingSince === 0) {
          this.pingPendingSince = this.pingLastTime;
        }
        try { this.ws.send('ping'); } catch (e) {}
        setTimeout(() => {
          if (this.ws && this.pingPendingSince > 0 && (Date.now() - this.pingPendingSince) > 2900) {
            try { this.ws.close(); } catch (e) {}
          }
        }, 3000);
      }
    
      private connect() {
        // One socket at a time. The start timer, a tab becoming visible and
        // the network coming back can each ask for a connection, and a tab
        // opened in the background holds the start timer back until it is
        // shown — then both asked at once. The second socket orphaned the
        // first: its onopen sent on the new one while that was still
        // connecting (InvalidStateError) and it stayed open on the server
        // for as long as the page lived.
        if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
          return;
        }
        if (this.reconnectTimeout) {
          clearTimeout(this.reconnectTimeout);
          this.reconnectTimeout = null;
        }
        clearInterval(this.pingInterval);
        const ws = new WebSocket(this.wsUrl);
        this.ws = ws;
        // A socket that has been replaced (closed, its close event still
        // on the way) must not touch the state of the one that replaced it.
        const current = () => this.ws === ws;
        ws.onopen = (event) => {
          if (!current()) return;
          this.pingLastTime = Date.now();
          this.pingPendingSince = this.pingLastTime;
          ws.send('ping');

          this.connected = true;
          this.connectionState.next("connected");

          this.reconnectTime = 1;
          this.authDone = false;
          // A single sign-on session may have ended while the socket was
          // down; the server says so again if not.
          if(this.oidcSession) this.user = "__noAuth";
          this.oidcSession = false;
          setTimeout(() => {
            if (!current()) return;
            // A subscription sent before the connection is authenticated is
            // answered with permissionDenied — the server has no way to know
            // yet who is asking. On a reconnect of a logged-in session that
            // race produced a "Permission denied for Sync: crosspoint" toast
            // even though the very next resendSync() after 'auth' succeeded.
            // With credentials in hand we wait for 'auth'; without them the
            // connection stays anonymous and there is nothing to wait for.
            if (this.pass != "") {
              // Safety net: if that authentication never completes (server
              // without users, changed password, ...) subscribe anyway after
              // a moment and let the server decide — better a denial we can
              // report than a client that quietly stops asking.
              setTimeout(() => {
                if (!current() || this.authDone || !this.connected) return;
                for (let key of Object.keys(this.syncList)) {
                  this.subscribeSync(this.syncList[key].channel, this.syncList[key].objectId);
                }
              }, 3000);
              return;
            }
            for (let key of Object.keys(this.syncList)) {
              this.subscribeSync(
                this.syncList[key].channel,
                this.syncList[key].objectId
              );
            }
          }, 1);
        };
        ws.onclose = (event) => {
          if (!current()) return;

          console.error(event)

          this.connected = false;
          this.connectionState.next("disconnected");

          clearInterval(this.pingInterval);
          this.pingInterval = null;
          this.pingPendingSince = 0;
          this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null;
            if (this.reconnectTime < 60) {
              this.reconnectTime++;
            }
            this.connect();
          }, this.reconnectTime * 1000);
        };
        ws.onerror = (event) => {};

        ws.onmessage = (event) => {
          if (!current()) return;
          if (typeof event.data == 'string' && event.data.startsWith('pong')) {
            this.pingRoundtrip = Date.now() - this.pingLastTime;
            this.pingPendingSince = 0;
          } else {
            this.processMessage(event.data);
          }
        };
        this.pingInterval = setInterval(() => {
          if (!current()) return;
          // If a previous ping never got answered within pingTimeoutMs we
          // assume the connection is dead — force-close so onclose fires
          // and the standard reconnect/backoff path takes over.
          if (this.pingPendingSince > 0 && (Date.now() - this.pingPendingSince) > this.pingTimeoutMs) {
            try { ws.close(); } catch (e) {}
            return;
          }
          if (ws.readyState === WebSocket.OPEN) {
            this.pingLastTime = Date.now();
            if (this.pingPendingSince === 0) {
              this.pingPendingSince = this.pingLastTime;
            }
            ws.send('ping');
          }
        }, this.pingIntervalMs);
      }
    
      private processMessage(text: string) {
        let message;
        try {
          message = JSON.parse(text);
        } catch (e) {
          console.error('WebSocket bad message, not JSON');
          return;
        }
        switch (message.type) {
          case 'response':
            this.processResponse(message);
            break;
          case 'sync':
            this.processSync(message);
            break;
          case 'authseed':
            this.authSeed = message.seed;
            this.oidcLabel = message.oidc?.label || "";
            if(this.authDone) break;   // signed in by a single sign-on session
            this.authRequest.next({request:false, username:message.user,denied:false, authDone:false});
            if(this.pass != ""){
              this.sendAuth();
            }
            break;
          case 'auth':
            this.user = message.user;
            this.oidcSession = message.oidc === true;
            this.authDone = true;
            this.authRequest.next({request:false, username:message.user,denied:false, authDone:true});
            this.resendSync();
            this.resetAuthTimer();
            break;
          case 'authfailed':
            this.user = "__noAuth";
            this.requestAuth(true);
            break;
          case 'permissionDenied':
            this.serverRejectedOnce = true;
            if(this.user == "__noAuth"){
              this.requestAuth();
            }else if(this.pass != "" && !this.authDone){
              // Authentication is still in flight: resendSync() runs the
              // moment 'auth' lands, so this denial is already handled.
              // Reporting it would only be noise.
            }else{
              this.addFeedback({
                level:"error",
                message:"Permission denied for Sync: "+message.data.name
              })
            }
        }
      }

      private authDone = false;
      public requestAuth(denied = false){
        this.authRequest.next({request:true, username:this.lastUsername,denied, authDone:false});
      }
      public doAuth(user:string,pass:string){
        this.user = user;
        this.lastUsername = this.user;
        localStorage.setItem("nmoscrosspoint_lastUsername",this.user);
        this.pass = sha256.sha256(pass);
        localStorage.setItem("nmoscrosspoint_pass",JSON.stringify({pass:this.pass,logout:false,time:new Date().getTime()}));
        //this.worker.postMessage(JSON.stringify({__setPass:this.pass}));
        this.sendAuth();
      }
      public oidcSignIn(){
        window.location.href = "/auth/oidc/login?return=" + encodeURIComponent(window.location.pathname + window.location.search);
      }
      public doLogout(){
        this.localLogout();
        // The session cookie would sign the next connection straight back in.
        if(this.oidcLabel){
          window.location.href = "/auth/oidc/logout";
        }
      }
      private localLogout(){
        this.user = "__noAuth"
        this.pass = "";
        localStorage.setItem("nmoscrosspoint_pass",JSON.stringify({pass:this.pass,logout:true,time:new Date().getTime()}));
        this.disconnect();

      }
      private sendAuth(){
        let proof = this.pass+this.authSeed;
        proof = sha256.sha256(proof);
        if (this.connected && this.ws) {
          this.ws.send(
            JSON.stringify({
              type: 'auth',
              user: this.lastUsername,
              password: proof,
            })
          );
        }


      }
    
      private processResponse(message: any) {
        if (message.hasOwnProperty('id') && message.hasOwnProperty('status')) {
          if (this.requestPromises.hasOwnProperty(message.id)) {
            if (this.requestPromises[message.id].done) {
              console.error('Duplicate Server Answer for request');
            } else {
              if (message.status >= 200 && message.status < 400) {
                this.requestPromises[message.id].resolve({
                  status: message.status,
                  message:message.message,
                  data: message.data,
                });
              } else if (message.status >= 400) {
                this.requestPromises[message.id].reject({
                  status: message.status,
                  message: message.message,
                  error: message.error,
                });
              }
              this.requestPromises[message.id].done = true;
            }
          } else {
            console.error('WebSocket bad response, id out of range');
          }
        } else {
          console.error('WebSocket bad response, missing parameters');
        }
      }
    
      public getConnectionState() {
        if (this.connected) {
          return 'connected';
        }
    
        return 'connecting';
      }
    
      public get(route: string) {
        return this.request('GET', route);
      }
    
      public post(route: string, data: any = {}) {
        return this.request('POST', route, data);
      }
    
      public request(method: string, route: string, data: any = null) {
        this.resetAuthTimer();
        this.loading++;
        let id = this.requestId++;
        let promise = new Promise((resolve, reject) => {
          if (this.connected && this.ws) {
            this.ws.send(
              JSON.stringify({
                type: 'request',
                method: method,
                id: id,
                route: route,
                data: data,
              })
            );
    
            this.requestPromises[id] = {
              reject,
              resolve,
              id: id,
              requestRoute: route,
              requestData: data,
              requestMethod: 'POST',
              done: false,
            };
    
            setTimeout(() => {
              if (!this.requestPromises[id].done) {
                this.loading--;
                this.requestPromises[id].reject({
                  status: 503,
                  message: 'Request timed out',
                });
              }
    
              delete this.requestPromises[id];
            }, 60000);
          } else {
            reject({ status: 503, message: 'WebSocket connection not open' });
          }
        });
        return promise;
      }
    
      private processSync(message: any) {
        /*
          type: "publish",
          channel: channelName,
          objectId: objectId,
          action: action,
          data:state
        */
    
        if (
          message.hasOwnProperty('channel') &&
          typeof message.channel == 'string' &&
          message.hasOwnProperty('action') &&
          typeof message.action == 'string'
        ) {
          if (
            this.syncList.hasOwnProperty(message.channel + '_' + message.objectId)
          ) {
            switch (message.action) {
              case 'init':
                this.syncList[message.channel + '_' + message.objectId].state =
                  message.data;
                break;
              case 'patch':
                applyPatch(
                  this.syncList[message.channel + '_' + message.objectId].state,
                  message.data
                );
                break;
            }
    
            this.syncList[message.channel + '_' + message.objectId].observable.next(
              this.syncList[message.channel + '_' + message.objectId].state
            );
          }
        }
      }
    
      public sync(channel: string, id: string | number = 0): Subject<any> {
        this.resetAuthTimer();
        const key = channel + '_' + id;
        if (!this.syncList.hasOwnProperty(key)) {
          this.syncList[key] = {
            channel: channel,
            observable: null,
            objectId: id,
            state: undefined,
            refCount: 0,
          };

          // Internal fan-out Subject. NEVER returned to callers — only used
          // by processSync() to push values to all per-caller wrappers.
          this.syncList[key].observable = new Subject<any>();
          this.subscribeSync(channel, id);
        }
        this.syncList[key].refCount++;

        // Return a *per-caller* wrapper Subject that mirrors the internal
        // shared Subject. Many components subscribe to the same channel and
        // each one calls `wrapper.unsubscribe()` in onDestroy. Calling
        // `.unsubscribe()` on an RxJS Subject permanently closes it, so if
        // we returned the shared instance directly, one component leaving
        // the route would silently kill updates for every other subscriber
        // — the symptom being a blank GUI that only F5 fixes. With the
        // wrapper, closing it only tears down that caller's forwarding;
        // the shared Subject and all other consumers stay alive.
        const inner = this.syncList[key].observable as Subject<any>;
        const wrapper = new Subject<any>();
        const fwd = inner.subscribe({
          next:  (v:any) => { try { wrapper.next(v); }  catch(e){} },
          error: (e:any) => { try { wrapper.error(e); } catch(e2){} },
        });
        const originalUnsub = wrapper.unsubscribe.bind(wrapper);
        wrapper.unsubscribe = () => {
          try { fwd.unsubscribe(); } catch(e){}
          try { originalUnsub();   } catch(e){}
        };

        if (this.syncList[key].state) {
          const cached = this.syncList[key].state;
          setTimeout(() => {
            try { wrapper.next(cached); } catch(e){}
          }, 0);
        }
        return wrapper;
      }
      public unsync(channel: string, id: string | number = 0) {
        try {
          this.syncList[channel + '_' + id].refCount--;
          if (this.syncList[channel + '_' + id].refCount < 1) {
            this.stopSync(channel, id);
            delete this.syncList[channel + '_' + id];
          }
        } catch (e) {}
      }
    
      private subscribeSync(channel: string, objectId: string | number = 0) {
        if (this.connected && this.ws) {
          this.ws.send(
            JSON.stringify({
              type: 'sync',
              channel: channel,
              objectId: objectId,
            })
          );
        }
      }
      private stopSync(channel: String, objectId: string | number = 0) {
        if (this.connected && this.ws) {
          this.ws.send(
            JSON.stringify({
              type: 'unsync',
              channel: channel,
              objectId: objectId,
            })
          );
        }
      }


};

const ServerConnector: _ServerConnector = new _ServerConnector();
export default ServerConnector;

