<p align="center"><img src="docs/banner.svg" alt="NMOS Crosspoint V3, the open-source NMOS controller for ST 2110, AES67 and MXL"></p>

A web-based NMOS controller for ST 2110, AES67 and MXL networks: see every device, route senders to receivers like on a classic crosspoint, and let it take care of the multicast addresses.

![Crosspoint matrix](Screenshots/crosspoint.png)

## Features

- **Crosspoint matrix:** connect any sender to any receiver via IS-05, with autotake or stage and TAKE. The colour shows what flows (video, audio, ANC), a dot the BCP-008 health. Sort by drag & drop.
- **Sender and receiver windows:** one click shows BCP-008 status, stream, SDP and the IS-08 channel map. Senders can be switched on and off there.
- **Details page:** every node, device, sender and receiver, live from the registry, with formats, bitrates, ST 2022-7 legs, SDP and a status dot for online and PTP. One search field for everything.
- **More NMOS:** IS-12 health and device data (BCP-008), IS-08 channel mapping, IS-07 events and tally, IS-13 descriptions and tags, and the link offset of receivers (`ext_link_offset_delay`).
- **Multicast DHCP:** multicast addresses from your own pools, optionally split by bandwidth. Duplicates are flagged.
- **Registry discovery:** via unicast DNS-SD or mDNS, or a static address. Without a registry, peer-to-peer: the Nodes announced via mDNS are read directly.
- **Audio monitor:** listen to any audio sender in the browser, optionally via a probe in the media network.
- **Aliases, hide, forget:** rename devices and flows, hide what you don't need, remove offline devices.
- **Virtual senders:** devices without NMOS join the matrix with their SDP.
- **NMOS Gateways:** publish chosen senders as a device in another registry. The mirrors follow their originals and can be connected over there, not changed. One Node per gateway, on a port of its own.
- **Web UI links:** open a device's own web page in one click.
- **Single sign-on:** optionally via an OpenID Connect provider, beside the local accounts; its groups or roles map onto the crosspoint's own. See [docs/oidc.md](docs/oidc.md).

Tested with Lawo, Riedel, Embrionix, AJA, Imagine, Sony, Grass Valley, Blackmagic, Merging, DirectOut, QSC and Matrox, and with more than 2000 flows.

![Details page](Screenshots/details.png)

![Receiver window with BCP-008 status](Screenshots/bcp008-status.png)

## Installation

You need an NMOS registry, for example [nmos-cpp](https://github.com/sony/nmos-cpp). A ready-made image is [rhastie/build-nmos-cpp](https://github.com/rhastie/build-nmos-cpp).

```shell
docker run -d --restart unless-stopped --network host --name nmos-crosspoint_v3 \
  -v "$(pwd)/server/config:/nmos-crosspoint/server/config" \
  -v "$(pwd)/server/state:/nmos-crosspoint/server/state" \
  gemini2350/nmos-crosspoint_v3:latest
```

Alternatively, run `docker compose up` with the `docker-compose.yml` from this repository.

Open `http://<host>` in a browser and log in with `admin` / `admin`. Then go to the Setup page and change the password. Everything else is configured there too, and the **?** next to each setting explains it.

`config` holds the settings and users; `state` holds the multicast leases, aliases and hidden flows.

![Setup page](Screenshots/setup.png)

## Development

In `server` and `ui`, run `npm install && npm run dev`.

## License

MIT, see [LICENSE.md](LICENSE.md).
