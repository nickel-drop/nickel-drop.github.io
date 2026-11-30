# NickelDrop

Send books and links to a Kobo e-reader from any browser, and books from calibre with the
[NickelDrop plugin](https://github.com/nickel-drop/calibre-plugin).

**Install it:** <https://nickel-drop.github.io/> (Chrome or Edge on a computer, with the
Kobo plugged in by USB).

The installer puts a small program and an add-on for the Kobo's reading app on the Kobo, and
gives it an account on a relay of your choice. While Wi-Fi is on, the add-on collects what was
sent: books go into the library, and it asks whether to open each link. **NickelDrop** in the
Kobo's **More** menu shows what's connected and connects another browser or app with a code.

## Which Kobos

| Firmware | Add-on | Tested |
|---|---|---|
| 6.x | `Kobo.tgz` (Qt 6) | a preview, tested on a Kobo Clara Colour with firmware 6.0 |
| 5.18 and later 5.x | `Kobo.tgz` (Qt 6) | not tested |
| 4.23 up to 5.0 | `KoboRoot.tgz` (Qt 5) | not tested |

The installer reads the firmware from the Kobo and picks the add-on. Other firmware can't run it.
On untested firmware, back up your books first. If the add-on crashes while the Kobo starts, it
takes itself out. To remove it, make an empty file named `uninstall-mod` in `.adds/nickeldrop`
on the Kobo and restart it.

## Relays

A relay passes what you send to the Kobo, and keeps it until the Kobo collects it. The
installer offers:

- **The official relay**, run by the NickelDrop author.
- **Community relays**, listed in [relays.json](relays.json).
- **Your own.**

Whoever runs a relay can see what passes through it, so choose one you trust. The installer
checks a relay with `GET <relay>/d/info` before using it.

**Listing a community relay:** open a pull request that adds it to `community` in
[relays.json](relays.json):

```json
{ "name": "A short name", "operator": "who runs it", "url": "https://relay.example.com" }
```

## What's here

This repository is the published site: the installer (`index.html`, `install.js`,
`install.css`), the relay list, and the files the installer puts on the Kobo (`files/`, with
their sizes and SHA-256 in `files/manifest.json`, which the installer checks). The files always
come from here, never from the relay you choose.

Third-party code in those files and its licences: [THIRD-PARTY.md](THIRD-PARTY.md).
