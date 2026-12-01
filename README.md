# vscode-ext-opencode

Native VS Code UI for [OpenCode](https://opencode.ai): an OpenCode view container with a Sessions view and streaming chat editors, running in your editor instead of the terminal.

## Status

Early development. The extension finds and starts its own OpenCode server; the Sessions view and chat editors follow. The requirements and specs below describe what is planned. Nothing is published to a marketplace.

## Requirements

- OpenCode 2.4.1 or newer; tested with the range `>=2.4.1 <2.5.0`. A newer version starts with a warning.
- OpenCode on the `PATH`, or its path in the setting `opencode.binaryPath`. In a DevContainer, OpenCode is installed inside the container.

## Install

Download `vscode-ext-opencode-X.Y.Z.vsix` from the latest [GitHub release](https://github.com/KingOfKalk/vscode-ext-opencode/releases) and install it:

```sh
code --install-extension vscode-ext-opencode-X.Y.Z.vsix
```

The [user guide](docs/user-guide.md) covers DevContainers, provider login and troubleshooting.

## Documentation

- [User guide](docs/user-guide.md)
- [Product requirements](docs/prd/prd-opencode-vscode-extension.md)
- [Specs](docs/specs/overview.md) and [ADRs](docs/specs/adr/)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## License

[MIT](LICENSE)
