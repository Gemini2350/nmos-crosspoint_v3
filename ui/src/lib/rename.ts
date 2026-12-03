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
