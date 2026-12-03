# Changelog

## [0.2.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.1.0...v0.2.0) (2026-12-03)


### Features

* **api:** connect to the instance and keep a live session store ([#31](https://github.com/KingOfKalk/vscode-ext-opencode/issues/31)) ([36d93c0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/36d93c0b22d74084a2322104d775ac357204a542))
* **chat:** open sessions in chat editor tabs ([#35](https://github.com/KingOfKalk/vscode-ext-opencode/issues/35)) ([3de4c0f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3de4c0ffd50d8c61a48aa929a27836689548c82b))
* **chat:** send, cancel and retry messages ([#39](https://github.com/KingOfKalk/vscode-ext-opencode/issues/39)) ([25ce57f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/25ce57f423df2d66e3364665c140df2bd5eb55d7))
* **chat:** stream answers with Markdown, code, thinking and tool blocks ([#36](https://github.com/KingOfKalk/vscode-ext-opencode/issues/36)) ([14af7b4](https://github.com/KingOfKalk/vscode-ext-opencode/commit/14af7b499e66cb2f5fe772808e0dc1c9f38eda96))
* **instance:** start and manage the own OpenCode instance ([#30](https://github.com/KingOfKalk/vscode-ext-opencode/issues/30)) ([3a97440](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3a974403a3811604c8ab9a16979e8996866090ee))
* **sessions:** list sessions in a Sessions view and start new ones ([#33](https://github.com/KingOfKalk/vscode-ext-opencode/issues/33)) ([279a8d7](https://github.com/KingOfKalk/vscode-ext-opencode/commit/279a8d72c2cdfaef5f8d1b9a5877d02128caa156))
* **version:** name the build commit, the OpenCode server and VS Code in Show Version ([#65](https://github.com/KingOfKalk/vscode-ext-opencode/issues/65)) ([e3124c8](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e3124c8f1a38bbacedb4ed8137133548ebd133f0))


### Bug Fixes

* **chat:** allow Send while only background subagents run, and clear Stop states ([#57](https://github.com/KingOfKalk/vscode-ext-opencode/issues/57)) ([77a702b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/77a702b9e1b658a7a13b433ca2b8c9dc50bfe1b4))
* **chat:** open long sessions at the latest message ([#51](https://github.com/KingOfKalk/vscode-ext-opencode/issues/51)) ([15bd83b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/15bd83b747ae0949d452813e22184bd96e0a2031))
* **chat:** say when the provider blocked an answer, and that it is incomplete ([#60](https://github.com/KingOfKalk/vscode-ext-opencode/issues/60)) ([bb668b2](https://github.com/KingOfKalk/vscode-ext-opencode/commit/bb668b2e1dad2009045948126521512e06484193))
* **chat:** show the subagent's live status and duration in its row ([#68](https://github.com/KingOfKalk/vscode-ext-opencode/issues/68)) ([adda37c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/adda37cc7738d6097b518767245f2f492db980a3))
* **chat:** show thinking without text as a plain row, and Copy as an icon ([#54](https://github.com/KingOfKalk/vscode-ext-opencode/issues/54)) ([c593eff](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c593eff7b1944e8842606744a3d2362406feab10))
* **config:** show the provider hint when the free provider is off ([#71](https://github.com/KingOfKalk/vscode-ext-opencode/issues/71)) ([0fc710c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/0fc710c2eb3d3a3373bffe85d2ca659f913f124e))
* **sessions:** select the session of the active chat editor ([#58](https://github.com/KingOfKalk/vscode-ext-opencode/issues/58)) ([615870e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/615870ea78599808497cb61b3ab5848160c430c8))
* **statusbar:** show restricted mode without the error colour ([#70](https://github.com/KingOfKalk/vscode-ext-opencode/issues/70)) ([d42fb53](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d42fb534722e0db43e23eacbe53976b5d22cc2cd))
* **store:** keep an incomplete answer ended after the next message ([#67](https://github.com/KingOfKalk/vscode-ext-opencode/issues/67)) ([7a04ae6](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7a04ae642b84d7991826f986ff327d5a2396b793))


### Code Refactoring

* **chat:** add a style system and the timeline look ([#42](https://github.com/KingOfKalk/vscode-ext-opencode/issues/42)) ([4a91d3e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/4a91d3e8d08bbf7d854283dbfbf88a058835a978))


### Documentation

* **prd:** record the v1 scope changes and the owner decisions of 2026-12-03 ([#53](https://github.com/KingOfKalk/vscode-ext-opencode/issues/53)) ([ccf805b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/ccf805bf64490d7ebc3c10222cb64fda2c5e223f))
* **specs:** a stopped step always closes its tool calls ([#72](https://github.com/KingOfKalk/vscode-ext-opencode/issues/72)) ([8ae23cd](https://github.com/KingOfKalk/vscode-ext-opencode/commit/8ae23cddd43d72c23d73911895434c67d2a8e72e))
* **specs:** bring specs, ADRs and the user guide in line with the decisions ([#52](https://github.com/KingOfKalk/vscode-ext-opencode/issues/52)) ([26caf8c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/26caf8ced7ee269c2e782c0134910f66ca3322bc))
* **specs:** the state machines of the extension as diagrams ([#62](https://github.com/KingOfKalk/vscode-ext-opencode/issues/62)) ([b4ae9d4](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b4ae9d4fd8215685dae63c8dbb86f31253e3f110))


### Tests

* **contract:** add the contract test harness, the Contract job and the probes ([#28](https://github.com/KingOfKalk/vscode-ext-opencode/issues/28)) ([3bf08e3](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3bf08e3267688046392cdd8e1fb385896ee4333f))

## 0.1.0 (2026-12-01)


### Documentation

* import the PRD, specs and ADRs ([#6](https://github.com/KingOfKalk/vscode-ext-opencode/issues/6)) ([b96b900](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b96b90018ca2923a0a22a58c312a4f92ddc4f96e))


### Build System

* scaffold the extension with CI ([#7](https://github.com/KingOfKalk/vscode-ext-opencode/issues/7)) ([60b2041](https://github.com/KingOfKalk/vscode-ext-opencode/commit/60b20415c9bd9edb7f402df4d2af171dda409fca))


### Continuous Integration

* add releases with the .vsix and Dependabot ([#8](https://github.com/KingOfKalk/vscode-ext-opencode/issues/8)) ([12a85a1](https://github.com/KingOfKalk/vscode-ext-opencode/commit/12a85a1585e93608bc4fb611ea90518bd4a8cfbb))
