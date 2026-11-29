# Third-party code in NickelDrop's files

The files the installer puts on a Kobo contain code from these projects. Their licences are in
[licenses/](licenses/).

| In | From | Licence |
|---|---|---|
| The add-on (`files/nickeldrop-Kobo.tgz`, `files/nickeldrop-KoboRoot.tgz`) | [NickelHook](https://github.com/pgaskin/NickelHook) by Patrick Gaskin, with Qt 6 support by Nico Verbruggen | MIT ([licenses/NickelHook.txt](licenses/NickelHook.txt)) |
| The add-on: its screens' look and its More menu entry | [NickelModManager](https://github.com/nicoverbruggen/NickelModManager) by Nico Verbruggen | MIT ([licenses/NickelModManager.txt](licenses/NickelModManager.txt)) |
| The add-on: icons drawn from these shapes | [Lucide](https://lucide.dev) | ISC ([licenses/Lucide.txt](licenses/Lucide.txt)) |
| The program (`files/nickeldrop`) | [Go](https://go.dev)'s standard library | BSD-3-Clause ([licenses/Go.txt](licenses/Go.txt)) |
| The program: certificates to check relays with, for Kobos without a current list | [golang.org/x/crypto/x509roots/fallback](https://pkg.go.dev/golang.org/x/crypto/x509roots/fallback) (its list comes from Mozilla's root store) | BSD-3-Clause ([licenses/golang.org-x-crypto.txt](licenses/golang.org-x-crypto.txt)) |

The add-on runs with the Kobo's own Qt libraries; none are included.
