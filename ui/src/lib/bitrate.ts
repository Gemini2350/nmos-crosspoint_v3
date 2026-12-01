// The bitrate of one stream, as the server calculated it from the stream's
// format (SDP / NMOS Flow, server/src/lib/bitrateHelper): never measured on
// the network. `bitrate` is { v, hint } or a plain number (older state);
// hint "max" = an estimated maximum (compressed video, ANC), "unknown" = the
// format allows no calculation. Audio is counted at 48 samples per packet,
// so a device with shorter packets (e.g. 125 µs) sends more than shown.

/** Tooltip for a shown bitrate; `kind` is the flow type or lease category. */
export function bitrateTip(bitrate:any, kind:string = ""):string {
  const v = typeof bitrate === "number" ? bitrate
          : (bitrate && typeof bitrate === "object") ? Number(bitrate.v) || 0 : 0;
  const hint = (bitrate && typeof bitrate === "object") ? (bitrate.hint || "ok") : "ok";
  if(hint === "unknown" || !(v > 0)) return "Bitrate unknown: it cannot be calculated from this format";
  if(hint === "max") return "Estimated maximum from the stream format, not measured\nPer leg";
  const lines = ["Calculated from the stream format, not measured", "Per leg, packet headers included"];
  if(kind === "audio" || kind === "audiochannel") lines.push("Audio counted at 48 samples per packet (1 ms at 48 kHz)");
  return lines.join("\n");
}
