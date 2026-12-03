# vscode-ext-opencode

Native VS Code UI for [OpenCode](https://opencode.ai): an OpenCode view container with a Sessions view and streaming chat editors, running in your editor instead of the terminal.

## Status

Early development. The extension finds and starts its own OpenCode server, lists sessions in the Sessions view and opens them in chat editors that stream answers with Markdown, code and tool blocks; you can send a message, stop it and retry a failed one. Permission requests and questions come with v0.3.0, so for now decide them in your OpenCode configuration (see the user guide). The requirements and specs below describe what is planned. Nothing is published to a marketplace.

## Requirements

- VS Code 1.95 or newer.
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
