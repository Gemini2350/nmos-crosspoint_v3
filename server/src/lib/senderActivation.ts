/*
 * May this crosspoint activate and deactivate senders (IS-05 master_enable)?
 * Setup: "Activate / Deactivate Senders", on by default. Off, the pages hide
 * the buttons and the server refuses the request, whoever sends it; nor does
 * a connection activate an inactive sender on its own.
 */

export const SENDER_ACTIVATION_OFF = "Activating and deactivating senders is switched off in Setup.";

export function senderActivationAllowed(settings: any): boolean {
    return settings?.allowSenderActivation !== false;
}

/** Auto-Activate Sender, as far as activating is allowed at all. */
export function autoActivateAllowed(settings: any): boolean {
    return senderActivationAllowed(settings) && !!settings?.autoActivateInactiveSender;
}
