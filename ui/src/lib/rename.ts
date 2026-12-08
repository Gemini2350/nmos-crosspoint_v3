// The two ways to rename something, for the RenameDialog (Details page) and
// the name field in the sender / receiver windows (Crosspoint).
import ServerConnector from "./ServerConnector/ServerConnectorService";

/** An alias in this crosspoint only. The NMOS name typed back in, or
 *  nothing, means "no alias". */
export function saveAlias(id: string, name: string, value: string): Promise<any> {
    const v = value.trim();
    return ServerConnector.post("changealias", { id, alias: v === name ? "" : v });
}

/** IS-13: the label on the device itself; null resets it there. Rejects
 *  with the device's own words. */
export function annotateName(id: string, label: string | null): Promise<any> {
    return ServerConnector.post("annotate", { id, label }).then(()=>{
        ServerConnector.addFeedback({ message: label === null ? "Name reset on the device (IS-13)" : "Name set on the device (IS-13)", level: "success" });
    });
}

/** IS-13: the description and user tags on the device itself, as they
 *  should be; the server sends only what differs. Rejects with the
 *  device's own words. */
export function saveNotes(id: string, description: string, tags: Array<{ name: string, value: string }>): Promise<any> {
    return ServerConnector.post("annotateNotes", { id, description, tags }).then((r: any)=>{
        if(r?.data?.changed === false) return;
        ServerConnector.addFeedback({ message: "Description and tags saved on the device (IS-13)", level: "success" });
    });
}

/** IS-13: reset the description and every user tag on the device. */
export function resetNotes(id: string): Promise<any> {
    return ServerConnector.post("annotateNotes", { id, reset: true }).then(()=>{
        ServerConnector.addFeedback({ message: "Description and tags reset on the device (IS-13)", level: "success" });
    });
}
