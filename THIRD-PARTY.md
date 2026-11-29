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
| The program: saving links as articles | [go-readability](https://github.com/go-shiori/go-readability) by Radhi Fadlillah | MIT ([licenses/go-readability.txt](licenses/go-readability.txt)) |
| The program: used by go-readability | [go-shiori/dom](https://github.com/go-shiori/dom) by Radhi Fadlillah | MIT ([licenses/go-shiori-dom.txt](licenses/go-shiori-dom.txt)) |
| The program: used by go-readability | [cascadia](https://github.com/andybalholm/cascadia) by Andy Balholm | BSD-2-Clause ([licenses/cascadia.txt](licenses/cascadia.txt)) |
| The program: used by go-readability | [dateparse](https://github.com/araddon/dateparse) by Aaron Raddon | MIT ([licenses/dateparse.txt](licenses/dateparse.txt)) |
| The program: used by go-readability | [chardet](https://github.com/gogs/chardet) | MIT ([licenses/chardet.txt](licenses/chardet.txt)) |
| The program: reading web pages | [golang.org/x/net](https://pkg.go.dev/golang.org/x/net) and [golang.org/x/text](https://pkg.go.dev/golang.org/x/text) | BSD-3-Clause ([licenses/golang.org-x-net.txt](licenses/golang.org-x-net.txt), [licenses/golang.org-x-text.txt](licenses/golang.org-x-text.txt)) |

The add-on runs with the Kobo's own Qt libraries; none are included. The program and the add-on
are built from [nickel-drop/nickeldrop](https://github.com/nickel-drop/nickeldrop) (MIT).
