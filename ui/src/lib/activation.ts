// Switch a sender or receiver on or off (master_enable) and say at the lower
// right how it went, in the style of the message after a switched crosspoint.
// The switch itself follows the crosspoint state, not this answer.
import ServerConnector from "./ServerConnector/ServerConnectorService";

export function openLog(id: number | string){
    document.location.href = "/logging?" + new URLSearchParams({ filterIds: "" + id }).toString();
}

export function switchFlow(kind: "sender" | "receiver", flow: any){
    const on = !flow.active, name = flow.alias || flow.name || kind;
    const tell = (ok: boolean, reason: string, log: number | string)=>{
        const f: any = { level: "neutral", time: ok ? 7000 : 15000, message: name,
            data: { type: "activation", on, ok, name, reason } };
        if(!ok && log !== "" && log !== undefined){ f.click = ()=>openLog(log); }
        ServerConnector.addFeedback(f);
    };
    return ServerConnector.post((on ? "enable" : "disable") + (kind === "sender" ? "Flow" : "Receiver"), { id: flow.id })
        .then((r: any)=>{ const d = r?.data || {}; tell(d.ok !== false, d.message || "", d.log); })
        .catch((e: any)=>{ tell(false, e?.message || "No answer from the server.", ""); });
}
