import ServerConnector from "../ServerConnector/ServerConnectorService";

/** A sender's SDP for the audio monitor, "" when there is none: virtual
 *  senders carry it on the flow, real ones are fetched from the server's
 *  manifest cache (raw SDPs are not part of any sync object). */
export async function senderSdp(flow: any): Promise<string> {
    if(typeof flow?.sdp === "string" && flow.sdp) return flow.sdp;
    const id = (typeof flow?.id === "string" && flow.id.startsWith("nmos_")) ? flow.id.substring(5) : "";
    if(!id) return "";
    try{
        const r: any = await ServerConnector.post("getSenderSdp", { id });
        return (r && r.data && typeof r.data.sdp === "string") ? r.data.sdp : "";
    }catch(e){ return ""; }
}
