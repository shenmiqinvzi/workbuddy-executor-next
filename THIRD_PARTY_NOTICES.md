# Third-Party Notices

This repository contains no vendored npm packages, NuGet packages, fonts, icon
sets, or other copied third-party source assets. `package.json` declares no
`dependencies` or `devDependencies`, and the desktop projects declare no
`PackageReference` entries.

The software runs on platforms supplied by the user:

| Platform component | License | Notes |
|---|---|---|
| Node.js (recommended 22.13+ / 24 LTS) | MIT | Includes Node.js and its bundled third-party components (for example V8, OpenSSL, ICU and SQLite), each under the licenses shipped with Node.js. |
| .NET SDK and .NET Windows Desktop Runtime / Windows Forms | MIT | Required to build and run the desktop client. |
| Git | GPL-2.0-only | Development tooling; not linked into or distributed with the project. |
| Windows | Microsoft license terms | Operating system platform. |

WorkBuddy, Codex, DeepSeek Harness/DSH, and any configured model provider are
external targets reached through configured commands or HTTP endpoints. Their
binaries, services, models, credentials, and trademarks are not part of this
repository and are not licensed by this project.

See `docs/reports/third-party-licenses.md` for the generated inventory and
commands to regenerate it.
