# vscode-ext-opencode

Native VS Code UI for [OpenCode](https://opencode.ai): an OpenCode view container with a Sessions view and a Status view, and streaming chat editors, running in your editor instead of the terminal.

## Status

Version 1.0. The extension finds and starts its own OpenCode server per window and gives it a native UI:

- **Sessions view** and **chat editors** that stream answers (Markdown, code, diagrams, tool blocks, subagents), with permission cards, questions, review of the agent's changes, revert and undo, queued messages, files and lines as context, and a Status Bar item and notifications that tell you who waits for you.
- **Status view**: which MCP servers OpenCode has and whether they work, which model providers are logged in, and a login for an MCP server that needs one.
- **Keyboard and screen readers**: everything in a chat editor works with the keyboard, and the guide lists every key and command.
- **Removing**: **OpenCode: Delete Data of This Workspace...** deletes the data of a workspace before you uninstall.
- English and German.

The requirements and specs below describe how it works. Nothing is published to a marketplace.

## Requirements

- VS Code 1.95 or newer, on Linux, macOS or Windows. In a DevContainer, Remote-SSH, WSL or Codespaces the extension runs on the remote side (Linux).
- OpenCode 2.4.1 or newer; tested with the versions 2.4.1, 2.4.6 and 2.5.1, range `>=2.4.1 <2.6.0`. A newer version starts with a warning.
- OpenCode on the `PATH`, or its path in the setting `opencode.binaryPath`. OpenCode is installed where the workspace is: inside the container, or on the remote machine.

## Install

Download `vscode-ext-opencode-X.Y.Z.vsix` from the latest [GitHub release](https://github.com/KingOfKalk/vscode-ext-opencode/releases) and install it:

```sh
code --install-extension vscode-ext-opencode-X.Y.Z.vsix
```

The [user guide](docs/user-guide.md) covers the install on each system, DevContainers, Remote-SSH, WSL and Codespaces, provider login, the keys and troubleshooting.

## Documentation

- [User guide](docs/user-guide.md)
- [Product requirements](docs/prd/prd-opencode-vscode-extension.md)
- [Specs](docs/specs/overview.md) and [ADRs](docs/specs/adr/)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)

## License

[MIT](LICENSE)
