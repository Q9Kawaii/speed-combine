# Speed Combine

A small Windows app that uses Wi-Fi, network cable and phone internet at the same time.

**[Download and details](https://q9kawaii.github.io/speed-combine/)**

Press **Combine** and Windows sends app traffic through a relay on your own PC, which spreads the
connections over every network you have. Apps that open many connections gain the most. A single
connection still uses one network. To speed up one large file, paste its link into the app, which
downloads parts of it over each network.

There are no servers and no account. Your previous Windows proxy settings are restored when you
stop, quit, or if the app crashes. Combined traffic does not go through a VPN.

This is an early version. If something does not work with Steam or another app, please open an issue.

## Releasing an update

1. Raise `version` in `package.json`, then run `npm install` and `npm run installer`.
2. Commit and push. The page shows the new version.
3. `gh release create v<version> release/Speed-Combine-Setup.exe`

Installed copies find it through **Check for updates** in the tray menu. The tag must be the version
with a `v` in front, and the file name must stay the same.

## Development

Needs Node.js 22 or newer.

```
npm install
npx install-electron
npm start          # build and run
npm run demo       # run with two pretend networks, leaves Windows settings alone
npm test
npm run installer  # writes release/Speed-Combine-Setup.exe
```
