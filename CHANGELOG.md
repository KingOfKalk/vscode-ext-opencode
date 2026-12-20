# Changelog

## [1.0.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.8.0...v1.0.0) (2026-12-20)


### Features

* **chat:** Thinking collapsed by default, with a live indicator while the model thinks ([#477](https://github.com/KingOfKalk/vscode-ext-opencode/issues/477)) ([0971a71](https://github.com/KingOfKalk/vscode-ext-opencode/commit/0971a71007204b6e1dc422f47b0b708c1d5cb0b2))
* **instance:** delete a workspace's OpenCode data, and test that an uninstall leaves nothing behind ([#454](https://github.com/KingOfKalk/vscode-ext-opencode/issues/454)) ([c967f9f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c967f9ffbb163199c697a3df8b9ee09a7e342e28))
* **manifest:** list the extension under the AI and Chat categories ([#439](https://github.com/KingOfKalk/vscode-ext-opencode/issues/439)) ([47f64ce](https://github.com/KingOfKalk/vscode-ext-opencode/commit/47f64cee513bc0433d6f54da4c76cdfbc01c6fa3))
* **opencode:** test OpenCode 2.4.6 and 2.5.1, widen the range to &lt;2.6.0, client instructions up to 128 KiB per level ([#443](https://github.com/KingOfKalk/vscode-ext-opencode/issues/443)) ([7cd16fc](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7cd16fcc93d67da3c0484494494bfe15d57e2e58))
* **status:** read-only Status view of MCP servers and providers ([#453](https://github.com/KingOfKalk/vscode-ext-opencode/issues/453)) ([a78ecdf](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a78ecdfcd984c5329622fc7fad1046607dcb256b))


### Bug Fixes

* **a11y:** act on the focused row in the Sessions view, open Status groups with rows, test the native views by keyboard ([#456](https://github.com/KingOfKalk/vscode-ext-opencode/issues/456)) ([e63192f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e63192fbd5d61aca5e548830380309419f08c822))
* **chat:** a colon after the labels of the detail column (Prompt, Input, Output, Error) ([#440](https://github.com/KingOfKalk/vscode-ext-opencode/issues/440)) ([2d60bff](https://github.com/KingOfKalk/vscode-ext-opencode/commit/2d60bffa4d828be2eb4782529c5c3d5858fc437d))
* **chat:** show the agent's configured model in the header before the first answer ([#470](https://github.com/KingOfKalk/vscode-ext-opencode/issues/470)) ([d5f22e9](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d5f22e95a3f6f4da1fd2f1d80da618ab02b41a0b))
* **log:** redact more credential shapes (URL user info, cookies, quoted values, forge tokens) ([#448](https://github.com/KingOfKalk/vscode-ext-opencode/issues/448)) ([44d3092](https://github.com/KingOfKalk/vscode-ext-opencode/commit/44d30927589b64da4c2fe36e47c288c145356ae2))
* **permissions:** remaining give-back races between overlapping review mode switches ([#450](https://github.com/KingOfKalk/vscode-ext-opencode/issues/450)) ([81c07ef](https://github.com/KingOfKalk/vscode-ext-opencode/commit/81c07ef63abc0e34d8623ac77bf5c963ec7d746c))
* **review:** saves during a stream outage while the session is idle ([#452](https://github.com/KingOfKalk/vscode-ext-opencode/issues/452)) ([c9032b0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c9032b0d38fa0a773c43b1b2a7f889b2401b44e4))
* **sessions:** keep a Quick Pick or input box open while a chat editor loads ([#460](https://github.com/KingOfKalk/vscode-ext-opencode/issues/460)) ([301210e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/301210e18711192bc0aa9970615a4dcdfd1749e9))
* **store:** a text delta can show twice after a mid-step history read or a resync (OpenCode 2.4.5+) ([#449](https://github.com/KingOfKalk/vscode-ext-opencode/issues/449)) ([e8283b6](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e8283b6dc8aa6392672fe876f0b010cab0ae23ef))


### Documentation

* **guide:** final pass of the user guide for v1.0.0 ([#459](https://github.com/KingOfKalk/vscode-ext-opencode/issues/459)) ([675800d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/675800d3f8540cf25ce1db3d41c8e72c17a78c11))
* **release:** release checklist for every environment and the Test column of the traceability matrix ([#462](https://github.com/KingOfKalk/vscode-ext-opencode/issues/462)) ([770da55](https://github.com/KingOfKalk/vscode-ext-opencode/commit/770da55c70dfa36feafc4e68781802cbfd4f07d1))
* **specs:** mark NFR-REL-06 deferred, fix the overview settings table ([#458](https://github.com/KingOfKalk/vscode-ext-opencode/issues/458)) ([a5a5acf](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a5a5acf545e44163b178e7fa9b1c85d5b9206e67))


### Tests

* **a11y:** keyboard-only walkthrough, screen reader checks and keyboard reference ([#445](https://github.com/KingOfKalk/vscode-ext-opencode/issues/445)) ([a980d38](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a980d38817600bff5d9ed4ceb20df1b255b2e717))
* close the traceability gaps found by [#434](https://github.com/KingOfKalk/vscode-ext-opencode/issues/434) ([#467](https://github.com/KingOfKalk/vscode-ext-opencode/issues/467)) ([e4a312b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e4a312b04d15664302ebfd80e07f7e8b678f6999))
* **contract:** probe MCP server status and provider logins ([#451](https://github.com/KingOfKalk/vscode-ext-opencode/issues/451)) ([70e5a93](https://github.com/KingOfKalk/vscode-ext-opencode/commit/70e5a9376e74cab456317f379e46a09dd25531b5))
* **integration:** hold the OpenCode start until the network recording runs in phase 2 ([#441](https://github.com/KingOfKalk/vscode-ext-opencode/issues/441)) ([27949a4](https://github.com/KingOfKalk/vscode-ext-opencode/commit/27949a4ba0d28abfcd2b8cfd0b5acf03d8774774))
* **uninstall:** wait for VS Code's clean-up, which deletes the extension's globalStorage ([#473](https://github.com/KingOfKalk/vscode-ext-opencode/issues/473)) ([a579261](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a579261c2e1f90014179dd6dbeb6f29fe3fb415d))


### Continuous Integration

* harden the Windows process sweep and update the docs after [#455](https://github.com/KingOfKalk/vscode-ext-opencode/issues/455) ([#469](https://github.com/KingOfKalk/vscode-ext-opencode/issues/469)) ([40ad974](https://github.com/KingOfKalk/vscode-ext-opencode/commit/40ad974fa6feed75a6fe44c8cc83c8da7c479ee8))
* make the Windows and macOS tests required checks ([#463](https://github.com/KingOfKalk/vscode-ext-opencode/issues/463)) ([edac009](https://github.com/KingOfKalk/vscode-ext-opencode/commit/edac0095d8e9843e5ab1cd4ca66411ded91c6b3f))
* smoke and integration tests with VS Code on Windows and macOS ([#446](https://github.com/KingOfKalk/vscode-ext-opencode/issues/446)) ([41736c6](https://github.com/KingOfKalk/vscode-ext-opencode/commit/41736c61e12c3da564f68758b8e4cdebc24b7a55))


### Chores

* **deps:** bump the dev-dependencies group across 1 directory with 3 updates ([#423](https://github.com/KingOfKalk/vscode-ext-opencode/issues/423)) ([25d11f6](https://github.com/KingOfKalk/vscode-ext-opencode/commit/25d11f6b618b9a19943425e30a5827e450e40247))
* **release:** release as 1.0.0 ([#474](https://github.com/KingOfKalk/vscode-ext-opencode/issues/474)) ([d3fd46d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d3fd46de35a2f8ab007f2f6216b25e8928673cb4))

## [0.8.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.7.0...v0.8.0) (2026-12-15)


### Features

* **chat:** Mermaid diagrams in theme colours, with their source and Copy ([#403](https://github.com/KingOfKalk/vscode-ext-opencode/issues/403)) ([6a8820e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6a8820ea2a8cec98ae96123b77b1a98ca9fa6552))
* **chat:** the agent's todo list, live under the header ([#408](https://github.com/KingOfKalk/vscode-ext-opencode/issues/408)) ([056d1b4](https://github.com/KingOfKalk/vscode-ext-opencode/commit/056d1b4a68b57e7f20cad5ff12962d5df5050392))
* **instructions:** default client instructions and the todo tool in the own instance's configuration ([#407](https://github.com/KingOfKalk/vscode-ext-opencode/issues/407)) ([28b81d5](https://github.com/KingOfKalk/vscode-ext-opencode/commit/28b81d54f181f26bd9e6c9b06da95fb8f4383a7f))
* **instructions:** edit, disable and reset the client instruction levels ([#414](https://github.com/KingOfKalk/vscode-ext-opencode/issues/414)) ([620d095](https://github.com/KingOfKalk/vscode-ext-opencode/commit/620d09573a3a3c996677c3ee4b6ff40f6d42c8a5))
* **instructions:** show the combined client instructions ([#413](https://github.com/KingOfKalk/vscode-ext-opencode/issues/413)) ([89dbff9](https://github.com/KingOfKalk/vscode-ext-opencode/commit/89dbff926356403f180b4081a5afd1a847f6a077))


### Bug Fixes

* **chat:** Mermaid follow-ups from the last review of [#390](https://github.com/KingOfKalk/vscode-ext-opencode/issues/390) ([#424](https://github.com/KingOfKalk/vscode-ext-opencode/issues/424)) ([c537133](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c53713381633a74b8814115bd654fca93c78f85c))
* **permissions:** saved edit approvals warning past 10,000 entries and lookup cache ([#400](https://github.com/KingOfKalk/vscode-ext-opencode/issues/400)) ([2491e2a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/2491e2ad27236b0ca6f334422984f2e6fefc5fdd))


### Documentation

* **agents:** write down the design rules and the milestone workflow ([#396](https://github.com/KingOfKalk/vscode-ext-opencode/issues/396)) ([1b0bb1a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/1b0bb1a3adf79f8454b35aedc7351a715301417d))


### Tests

* **contract:** check the unpacked OpenCode binary and block requests to real providers ([#415](https://github.com/KingOfKalk/vscode-ext-opencode/issues/415)) ([81192aa](https://github.com/KingOfKalk/vscode-ext-opencode/commit/81192aa45420bdf1eef3a1c58055d980cf0deab0))
* **contract:** P12's 64 MiB calls get their own timeout ([#418](https://github.com/KingOfKalk/vscode-ext-opencode/issues/418)) ([39ce5f8](https://github.com/KingOfKalk/vscode-ext-opencode/commit/39ce5f8c9d39fdb6fef8c6d789d6248950bb375e))
* **contract:** P2 probe no longer requires two quick writes to coalesce ([#410](https://github.com/KingOfKalk/vscode-ext-opencode/issues/410)) ([8ec7abb](https://github.com/KingOfKalk/vscode-ext-opencode/commit/8ec7abbde4498a89ad28a70f2bf1878611edf754))
* **contract:** P3 probe tells the config change's events from the catalog load's ([#401](https://github.com/KingOfKalk/vscode-ext-opencode/issues/401)) ([fb02a38](https://github.com/KingOfKalk/vscode-ext-opencode/commit/fb02a38b8b280c18c03794cf3d785c3d2c4731d1))
* **contract:** probe client instructions and the todo tool before building v0.8.0 ([#402](https://github.com/KingOfKalk/vscode-ext-opencode/issues/402)) ([6bf49f1](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6bf49f12f8aa00c3339450b1237a4593f49400db))
* **e2e:** the loud-palette check also reads filter ([#420](https://github.com/KingOfKalk/vscode-ext-opencode/issues/420)) ([d793401](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d793401e6939169c747a4f327fc415b33a6ca570))
* **integration:** the network backstop and the mock guard for the integration tests ([#416](https://github.com/KingOfKalk/vscode-ext-opencode/issues/416)) ([63c5cdc](https://github.com/KingOfKalk/vscode-ext-opencode/commit/63c5cdc478964a76a5b719fd428d89ae3b70153e))
* **unit:** wait for exec before reading a child's environment ([#425](https://github.com/KingOfKalk/vscode-ext-opencode/issues/425)) ([7cf2462](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7cf2462d97d17e985905f9e26ff116504c663bec))


### Continuous Integration

* skip heavy jobs on docs-only pull requests, split E2E into 3 shards ([#398](https://github.com/KingOfKalk/vscode-ext-opencode/issues/398)) ([0adcb50](https://github.com/KingOfKalk/vscode-ext-opencode/commit/0adcb5035bcaab66a251ea2e58329d844f3a010e))


### Chores

* **deps:** bump the github-actions group across 2 directories with 1 update ([#422](https://github.com/KingOfKalk/vscode-ext-opencode/issues/422)) ([80bd204](https://github.com/KingOfKalk/vscode-ext-opencode/commit/80bd204f0b77e8c0f1c37cd5f227ab7a9d2f34a4))

## [0.7.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.6.0...v0.7.0) (2026-12-13)


### Features

* **permissions:** hold every edit in review mode "per change": rules per agent ([#365](https://github.com/KingOfKalk/vscode-ext-opencode/issues/365)) ([cb4273d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/cb4273db0f14fd72f798e59171ae893d84bb9978))
* **review:** "Per change" in the review mode picker, and the saved edit approvals warning ([#386](https://github.com/KingOfKalk/vscode-ext-opencode/issues/386)) ([d45c9c8](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d45c9c820af5bd582e0bd677774c5ad8ab4e392b))
* **review:** "per change" in the review states: waiting for review and the task result ([#373](https://github.com/KingOfKalk/vscode-ext-opencode/issues/373)) ([aea3d7b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/aea3d7b6ca4aaaecdc65818d5c55ce929813a7fb))
* **review:** review cards for held edits — Accept, and Reject with feedback ([#366](https://github.com/KingOfKalk/vscode-ext-opencode/issues/366)) ([9bc75e0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/9bc75e07d5b2db3c0f80ef20b62e50757ffd7d34))


### Bug Fixes

* **permissions:** give back "per change" with its rules after a failed switch ([#380](https://github.com/KingOfKalk/vscode-ext-opencode/issues/380)) ([c8e644e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c8e644ea191fc66f7c3f605ea4a148d5c64bedc9))
* **permissions:** give-back edge cases after a failed per-change switch ([#384](https://github.com/KingOfKalk/vscode-ext-opencode/issues/384)) ([f9c0d2e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/f9c0d2e82a20948705e431d5d91fa538c9289b1e))
* **permissions:** keep a slow per-change switch's rules until its mode lands ([#378](https://github.com/KingOfKalk/vscode-ext-opencode/issues/378)) ([001ab54](https://github.com/KingOfKalk/vscode-ext-opencode/commit/001ab541871636301748c72cc113101c15c89840))
* **permissions:** remove or hold per-change rules left behind when their marker and mode are lost ([#372](https://github.com/KingOfKalk/vscode-ext-opencode/issues/372)) ([3efc2ae](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3efc2ae12a3471248b7bcf424ba5346a70a17437))
* **revert:** serialize a send with a running revert stage ([#362](https://github.com/KingOfKalk/vscode-ext-opencode/issues/362)) ([e58bf0e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e58bf0e407501c39a5d79b5fb9f39d925c46acfa))
* **review:** never mark a turn final from a read that a re-run made stale ([#383](https://github.com/KingOfKalk/vscode-ext-opencode/issues/383)) ([5ae6abb](https://github.com/KingOfKalk/vscode-ext-opencode/commit/5ae6abb8e3eae7ad190b609a9ab8419c2ecc7ef9))
* **review:** resolve ../ paths of held edits against the session folder, probe the paths of a session in a Git subfolder ([#376](https://github.com/KingOfKalk/vscode-ext-opencode/issues/376)) ([5a64bcf](https://github.com/KingOfKalk/vscode-ext-opencode/commit/5a64bcf52fde0ca1043fc155a9b17c2f4c0b4758))
* **review:** retry failed review-record writes and keep them across a window reload ([#361](https://github.com/KingOfKalk/vscode-ext-opencode/issues/361)) ([559f00d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/559f00dfe3a75dc9dfe5bd424c02308e1bcfb29f))
* **review:** treat a held edit first seen after a reconnect as not checkable ([#371](https://github.com/KingOfKalk/vscode-ext-opencode/issues/371)) ([1669e5a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/1669e5a7542ae4c4d90afd1daf864b0ed92c13e9))
* **review:** watch the files of a held edit while their first read runs ([#377](https://github.com/KingOfKalk/vscode-ext-opencode/issues/377)) ([9d8d638](https://github.com/KingOfKalk/vscode-ext-opencode/commit/9d8d638d911685f823d9a214bd764bd3f3bd328a))


### Tests

* **contract:** probe edit permission requests before building "per change" ([#363](https://github.com/KingOfKalk/vscode-ext-opencode/issues/363)) ([4fc912d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/4fc912dd894ffbc2c7d65fe92e8456c5d0746ed3))

## [0.6.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.5.0...v0.6.0) (2026-12-12)


### Features

* **chat:** tree connectors in the list of running subagents ([#330](https://github.com/KingOfKalk/vscode-ext-opencode/issues/330)) ([faff432](https://github.com/KingOfKalk/vscode-ext-opencode/commit/faff4328ff9f1c17db9c743e5e7f3ef8afc80919))
* **chat:** usage over the session tree ([#306](https://github.com/KingOfKalk/vscode-ext-opencode/issues/306)) ([6420c71](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6420c71b759a75a78dc6d75517377a3e4aed51ee))
* **review:** a subagent deleted before the task end still shows its changes ([#329](https://github.com/KingOfKalk/vscode-ext-opencode/issues/329)) ([d148844](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d148844b4ffd4c95e172eb7214e6d1daedcd94b1))
* **review:** subagents' changes in the task result ([#320](https://github.com/KingOfKalk/vscode-ext-opencode/issues/320)) ([dafce4a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/dafce4a1721cd5e45ca941b91baf03efe6742380))
* **sessions:** subagent sessions as a tree in the Sessions view ([#307](https://github.com/KingOfKalk/vscode-ext-opencode/issues/307)) ([efaaad8](https://github.com/KingOfKalk/vscode-ext-opencode/commit/efaaad847389135acef9085a7b050f903539d81f))
* **subagents:** child requests across the tree, and inherited modes checked ([#315](https://github.com/KingOfKalk/vscode-ext-opencode/issues/315)) ([eee8fe0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/eee8fe04cb0fab1033f822b3cca21753d4b98125))
* **subagents:** one text budget per message for subagent blocks ([#321](https://github.com/KingOfKalk/vscode-ext-opencode/issues/321)) ([b0de195](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b0de1954799142557cc13c499f651e9a94a0076c))
* **subagents:** the "N agents" pill and the list of running subagents ([#325](https://github.com/KingOfKalk/vscode-ext-opencode/issues/325)) ([c52214c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c52214cf08b5a7a59275bdd5f63bc33e34fd5370))
* **subagents:** the subagent block in the parent's stream ([#317](https://github.com/KingOfKalk/vscode-ext-opencode/issues/317)) ([17fe6e7](https://github.com/KingOfKalk/vscode-ext-opencode/commit/17fe6e7a09802fbc4dffec7ea685428bed5324ae))
* **subagents:** the subagent's chat editor, its header, read-only while it works ([#310](https://github.com/KingOfKalk/vscode-ext-opencode/issues/310)) ([62c45ae](https://github.com/KingOfKalk/vscode-ext-opencode/commit/62c45ae1294c488d7ac32353d50e790a6f9f4f2a))


### Bug Fixes

* **review:** a commit at the task's last user turn keeps the marks of earlier subagent results ([#319](https://github.com/KingOfKalk/vscode-ext-opencode/issues/319)) ([c4d8121](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c4d812159ceb4ed15e760ee403b3428305d964c7))
* **review:** a committed revert keeps the changes of subagents only the task result listed ([#336](https://github.com/KingOfKalk/vscode-ext-opencode/issues/336)) ([3b6c3cc](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3b6c3cc4d098c7109f87f42c77f50b32b5bab8e1))
* **review:** a deleted subagent's later write on a shared path stays to review ([#335](https://github.com/KingOfKalk/vscode-ext-opencode/issues/335)) ([f9d9689](https://github.com/KingOfKalk/vscode-ext-opencode/commit/f9d96893385a22413e57a3113c2fe5757e72d272))
* **review:** a reverted task keeps its subagents' changes reviewable ([#326](https://github.com/KingOfKalk/vscode-ext-opencode/issues/326)) ([b75a50a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b75a50ad0e3cc1d87099097687de0fc50a16b58a))
* **review:** a task's file resolves only when every turn that changed it has a state ([#305](https://github.com/KingOfKalk/vscode-ext-opencode/issues/305)) ([2c5eb53](https://github.com/KingOfKalk/vscode-ext-opencode/commit/2c5eb53f4f9f7f069427c76f6abb97fc5945ffdc))
* **review:** again marks across windows, commits and unreadable records ([#314](https://github.com/KingOfKalk/vscode-ext-opencode/issues/314)) ([0288716](https://github.com/KingOfKalk/vscode-ext-opencode/commit/0288716fa83c3af7d05f3f805b63b8a47babbed8))
* **review:** backstop for deleted subagents: bounded history read, provisional record, clock skew and review leftovers ([#355](https://github.com/KingOfKalk/vscode-ext-opencode/issues/355)) ([c03f87e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c03f87e4222fe32a7dc87b962ada478645c99dbe))
* **review:** backstop for deleted subagents: grandchildren, steps past the cap, partly loaded history ([#346](https://github.com/KingOfKalk/vscode-ext-opencode/issues/346)) ([22aa72c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/22aa72c34a7ee2924b1680482b3530fe3ef3d07a))
* **review:** clear the counts a committed revert keeps ([#342](https://github.com/KingOfKalk/vscode-ext-opencode/issues/342)) ([73929ac](https://github.com/KingOfKalk/vscode-ext-opencode/commit/73929acee90494f66f0c22fcdf288c953e32acc6))
* **review:** keep the review record under OpenCode's metadata size limit ([#350](https://github.com/KingOfKalk/vscode-ext-opencode/issues/350)) ([3344bf0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3344bf0c753b957c2cc7b01f939bf85930587fba))
* **review:** remaining review findings of the restored-row check ([#344](https://github.com/KingOfKalk/vscode-ext-opencode/issues/344)) ([532e66f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/532e66f212da9eaa4e5013290076e742d200988d))
* **review:** remaining task result review findings of [#322](https://github.com/KingOfKalk/vscode-ext-opencode/issues/322) and [#323](https://github.com/KingOfKalk/vscode-ext-opencode/issues/323) ([#340](https://github.com/KingOfKalk/vscode-ext-opencode/issues/340)) ([d47b6e6](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d47b6e6b2452c7c3b800dbf97a8943c1eb9f982b))
* **review:** rows a revert already restored are not left to review ([#338](https://github.com/KingOfKalk/vscode-ext-opencode/issues/338)) ([970d9e9](https://github.com/KingOfKalk/vscode-ext-opencode/commit/970d9e9784d0b534e4525170c9f6306d83bba334))


### Tests

* **contract:** make probe P6 wait for the children before checking the interrupt ([#351](https://github.com/KingOfKalk/vscode-ext-opencode/issues/351)) ([70bf7f9](https://github.com/KingOfKalk/vscode-ext-opencode/commit/70bf7f96709f481223d633882719d12b9fcd0d25))
* **contract:** probe a prompt right after a revert stage and compare only user messages in P7 ([#353](https://github.com/KingOfKalk/vscode-ext-opencode/issues/353)) ([aea8a1a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/aea8a1ac89ab0ba42726849b98dbea5e1645bff9))
* **contract:** probe the child sessions of subagents ([#308](https://github.com/KingOfKalk/vscode-ext-opencode/issues/308)) ([88fec98](https://github.com/KingOfKalk/vscode-ext-opencode/commit/88fec980d6c079ede57f26dc29e02be2eb71a534))
* **contract:** the task result's subagent sources ([#328](https://github.com/KingOfKalk/vscode-ext-opencode/issues/328)) ([97b2e1f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/97b2e1f41b67f4b357cfebdae3ed22043bfcebd9))


### Continuous Integration

* give the Contract job 30 minutes ([#313](https://github.com/KingOfKalk/vscode-ext-opencode/issues/313)) ([ddd39a6](https://github.com/KingOfKalk/vscode-ext-opencode/commit/ddd39a678f005ab71b85ec9061f575dfbf3f825d))
* run the Contract job per OpenCode version and harden the P7 prompt probe ([#345](https://github.com/KingOfKalk/vscode-ext-opencode/issues/345)) ([aa2734b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/aa2734b7aa8ff448f0582f0341b16bfbd8339baf))

## [0.5.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.4.0...v0.5.0) (2026-12-09)


### Features

* **chat:** /new takes the context chips along to the new session ([#282](https://github.com/KingOfKalk/vscode-ext-opencode/issues/282)) ([fb9da81](https://github.com/KingOfKalk/vscode-ext-opencode/commit/fb9da81ea79974594c1b2ec722787638f34aa6ca))
* **chat:** /rename renames the session from the chat ([#224](https://github.com/KingOfKalk/vscode-ext-opencode/issues/224)) ([57a8083](https://github.com/KingOfKalk/vscode-ext-opencode/commit/57a808383f8d91f4d4461b7a03146ec9f7576189))
* **chat:** a name-based 'sensitive' badge on context chips ([#290](https://github.com/KingOfKalk/vscode-ext-opencode/issues/290)) ([a48cba5](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a48cba536c9b191f01042b44b585e2c344d913b8))
* **chat:** Edit of a queued message restores its attachments as chips ([#294](https://github.com/KingOfKalk/vscode-ext-opencode/issues/294)) ([34c63f3](https://github.com/KingOfKalk/vscode-ext-opencode/commit/34c63f3a77c7b209679a48588dc07001d5199c4f))
* **chat:** model IDs, match count and a host-side filter in the model list ([#296](https://github.com/KingOfKalk/vscode-ext-opencode/issues/296)) ([8a88423](https://github.com/KingOfKalk/vscode-ext-opencode/commit/8a88423e6b9b16efc94aadd7ceb7f98ff961ab4f))
* **chat:** show the context chips of sent user messages in the history ([#283](https://github.com/KingOfKalk/vscode-ext-opencode/issues/283)) ([40db5dd](https://github.com/KingOfKalk/vscode-ext-opencode/commit/40db5dddf01b945af801e31ba13ddd26ace80ddb))
* **review:** a diff engine for OpenCode's patches ([#240](https://github.com/KingOfKalk/vscode-ext-opencode/issues/240)) ([3ed2605](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3ed260513561a7362ce8eea67427df0ffb7972ff))
* **review:** accept and discard per file ([#279](https://github.com/KingOfKalk/vscode-ext-opencode/issues/279)) ([5b1e552](https://github.com/KingOfKalk/vscode-ext-opencode/commit/5b1e55211f75d0977de9a5ce73eb58a8d40d4cbf))
* **review:** changed files under each answer, with the compact and whole-file diff ([#245](https://github.com/KingOfKalk/vscode-ext-opencode/issues/245)) ([cfb4075](https://github.com/KingOfKalk/vscode-ext-opencode/commit/cfb40757db26de3a60b62de2c1de27f2e1ca24e5))
* **review:** diffs in edit tool rows ([#268](https://github.com/KingOfKalk/vscode-ext-opencode/issues/268)) ([4ce2edc](https://github.com/KingOfKalk/vscode-ext-opencode/commit/4ce2edc0efdb23eeee1ca7ccfcf094a3c027579b))
* **review:** files the agent changes while they are open in an editor ([#246](https://github.com/KingOfKalk/vscode-ext-opencode/issues/246)) ([85d6e5b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/85d6e5bccca4acf3e809fa2d512f2fd80a4072bd))
* **review:** open changes in the native diff editor, and Open all ([#269](https://github.com/KingOfKalk/vscode-ext-opencode/issues/269)) ([e13a731](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e13a731cb81afff55c983d679b5998d3b607ef7a))
* **review:** result summary at task end, and waiting for review ([#284](https://github.com/KingOfKalk/vscode-ext-opencode/issues/284)) ([77bbd1f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/77bbd1fd4683e347ab4098c6a2e2d5d16c93ccf6))
* **review:** revert to before a message, undo the revert, /undo and /redo ([#247](https://github.com/KingOfKalk/vscode-ext-opencode/issues/247)) ([a7c2379](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a7c2379bcf4778def796a20d043878519b3e9886))
* **review:** review mode per session — per task or none — with a default ([#244](https://github.com/KingOfKalk/vscode-ext-opencode/issues/244)) ([a6ae952](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a6ae9527777fda8dddf9f365e53663378f8551e4))
* **review:** the review manager — changes per turn, revert state in the store ([#243](https://github.com/KingOfKalk/vscode-ext-opencode/issues/243)) ([e43ae9a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e43ae9a12b6830804b826a33b1bfc3f142ae1f02))
* **review:** the session's changes in a panel of the chat editor ([#280](https://github.com/KingOfKalk/vscode-ext-opencode/issues/280)) ([c442881](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c442881c9b79b71836172003df1a6fce30255feb))


### Bug Fixes

* **chat:** @ offers hidden files that Git does not ignore ([#237](https://github.com/KingOfKalk/vscode-ext-opencode/issues/237)) ([067d38f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/067d38f363d4ea7e8932c0958737ffa7fd33b817))
* **chat:** a roomier diff box, like VS Code's diff editor ([#267](https://github.com/KingOfKalk/vscode-ext-opencode/issues/267)) ([7f94504](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7f945041721d27f28ed907a33b1b4ea3c35be4ac))
* **chat:** an empty line between the time of a user message and the answer ([#265](https://github.com/KingOfKalk/vscode-ext-opencode/issues/265)) ([646c2c8](https://github.com/KingOfKalk/vscode-ext-opencode/commit/646c2c8bbdebd962e33381da299f3d84d34f0c2b))
* **chat:** answer footer shows the same model ID of two providers once ([#287](https://github.com/KingOfKalk/vscode-ext-opencode/issues/287)) ([df505ee](https://github.com/KingOfKalk/vscode-ext-opencode/commit/df505ee57a50c0d03e368a61a7dada20d018617f))
* **chat:** blank space below long diffs, and the whole view scrolls to the change ([#271](https://github.com/KingOfKalk/vscode-ext-opencode/issues/271)) ([f385a15](https://github.com/KingOfKalk/vscode-ext-opencode/commit/f385a154b604fdd1bb65d0f3aa022af92b58abbf))
* **chat:** close the remaining context-grant gaps after a reload ([#262](https://github.com/KingOfKalk/vscode-ext-opencode/issues/262)) ([b2fb750](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b2fb75068586937635da39d19924b229a8ac87c8))
* **chat:** hardening of hidden files in @, follow-ups of [#220](https://github.com/KingOfKalk/vscode-ext-opencode/issues/220) ([#291](https://github.com/KingOfKalk/vscode-ext-opencode/issues/291)) ([6addd75](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6addd75996cb488aa087fc9dd761f5f627ac68eb))
* **chat:** Stop stays in one place, at the right of the input toolbar ([#236](https://github.com/KingOfKalk/vscode-ext-opencode/issues/236)) ([a90eb73](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a90eb737c86ba808dd83a02ca232e68017a450dd))
* **chat:** the time of a user message goes below its box ([#223](https://github.com/KingOfKalk/vscode-ext-opencode/issues/223)) ([c8c4994](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c8c4994e5685ff2a40d3e538225ac97647c054d6))
* **chat:** times of tool rows with a file link end on the shared edge ([#278](https://github.com/KingOfKalk/vscode-ext-opencode/issues/278)) ([a5f7484](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a5f748473cf92d03118021dc435e2d46caffaad8))
* **l10n:** singular and plural forms for counts ([#253](https://github.com/KingOfKalk/vscode-ext-opencode/issues/253)) ([177d8b0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/177d8b03837a25d5e330593ae631a78b7751ee67))
* **review:** a turn larger than the review cache is read again and again ([#276](https://github.com/KingOfKalk/vscode-ext-opencode/issues/276)) ([6de9ee6](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6de9ee6f94da76fef0450340bd1840e070388ec4))
* **review:** Accept must not accept later changes the task view didn't show ([#288](https://github.com/KingOfKalk/vscode-ext-opencode/issues/288)) ([7b4e118](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7b4e118e3061562c8f2d0d5b2867884803974127))
* **review:** changed-file rows overflow at 320 px ([#292](https://github.com/KingOfKalk/vscode-ext-opencode/issues/292)) ([fb5d729](https://github.com/KingOfKalk/vscode-ext-opencode/commit/fb5d729f74b995261e0a85665514f19b07ce7c66))
* **review:** follow-ups of revert and undo ([#263](https://github.com/KingOfKalk/vscode-ext-opencode/issues/263)) ([bc90166](https://github.com/KingOfKalk/vscode-ext-opencode/commit/bc9016638dd0af24b0a2d5a33d7d446ac6f5b83f))
* **review:** follow-ups of the changed-files block ([#259](https://github.com/KingOfKalk/vscode-ext-opencode/issues/259)) ([37e7478](https://github.com/KingOfKalk/vscode-ext-opencode/commit/37e7478eeba1d8c6cba01deac33a60f46526381f))
* **review:** follow-ups of the open-editor warnings ([#257](https://github.com/KingOfKalk/vscode-ext-opencode/issues/257)) ([1d9bbdc](https://github.com/KingOfKalk/vscode-ext-opencode/commit/1d9bbdcfcc737dba959bdc92e3deecef6e0dbd19))
* **review:** harden the diff engine before Discard writes files ([#256](https://github.com/KingOfKalk/vscode-ext-opencode/issues/256)) ([a627d8c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a627d8cc38ef5ab5e14b5e4d5db7c9d7ee8cce82))
* **sessions:** row time as "name · 4 days" ([#289](https://github.com/KingOfKalk/vscode-ext-opencode/issues/289)) ([1284bdd](https://github.com/KingOfKalk/vscode-ext-opencode/commit/1284bdd9b6e8a986311fa07c63ef179269acf86b))


### Performance Improvements

* **api:** one catalog reader for ProviderCheck and PickerCatalog ([#238](https://github.com/KingOfKalk/vscode-ext-opencode/issues/238)) ([b08bf5d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b08bf5d82d9896e3ac9da655392905c370ce8c46))
* **chat:** send the agent list once per chat editor, not in every ViewSession ([#258](https://github.com/KingOfKalk/vscode-ext-opencode/issues/258)) ([d182d72](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d182d72c3f46b8e5f7eeb4d271cb229534f895f2))


### Tests

* **contract:** probe diffs, snapshots and revert before building on them ([#241](https://github.com/KingOfKalk/vscode-ext-opencode/issues/241)) ([67961e0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/67961e09c49dfaf81b1ff3ffb1b034089dc396af))


### Continuous Integration

* **e2e:** more time for the E2E job and a faster Chromium install ([#252](https://github.com/KingOfKalk/vscode-ext-opencode/issues/252)) ([128897c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/128897cb9e0c370b31430796e32784e8b4ca3c29))

## [0.4.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.3.0...v0.4.0) (2026-12-07)


### Features

* **chat:** @-mentions for files, folders and subagents ([#199](https://github.com/KingOfKalk/vscode-ext-opencode/issues/199)) ([a0c1839](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a0c1839a8671dbf2f9a5c8345c4d34f51fb2e664))
* **chat:** a compact input toolbar ([#213](https://github.com/KingOfKalk/vscode-ext-opencode/issues/213)) ([cc8844d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/cc8844d886613a8c4059c5acb3f446db48c22af1))
* **chat:** clickable file paths in answers and tool rows ([#179](https://github.com/KingOfKalk/vscode-ext-opencode/issues/179)) ([c2defe3](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c2defe3e4f20903ba17520b45ada9804b1560bbd))
* **chat:** metrics per answer, arrival times and the usage indicator ([#185](https://github.com/KingOfKalk/vscode-ext-opencode/issues/185)) ([7dafcae](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7dafcae2bcf353948a12c15964b8d464b1b2f6e4))
* **chat:** model and agent pickers in the input bar and the header ([#184](https://github.com/KingOfKalk/vscode-ext-opencode/issues/184)) ([5225cb2](https://github.com/KingOfKalk/vscode-ext-opencode/commit/5225cb2daba0ac6bbbdbcb8bb760c97f3f2d9625))
* **chat:** one format for times and answer details ([#214](https://github.com/KingOfKalk/vscode-ext-opencode/issues/214)) ([5a63628](https://github.com/KingOfKalk/vscode-ext-opencode/commit/5a63628d283db40c6763804588bdfb1cc974a3bb))
* **chat:** one kind of picker, and a rule for dialogs ([#217](https://github.com/KingOfKalk/vscode-ext-opencode/issues/217)) ([12b0319](https://github.com/KingOfKalk/vscode-ext-opencode/commit/12b0319bf16213918e6bcd525f9a100d9f7a7479))
* **chat:** queue messages while the agent works ([#186](https://github.com/KingOfKalk/vscode-ext-opencode/issues/186)) ([2e56c33](https://github.com/KingOfKalk/vscode-ext-opencode/commit/2e56c33d3890de1c1142add73cbc7bed3b808a8f))
* **chat:** recall earlier messages in the input box with the arrow keys ([#156](https://github.com/KingOfKalk/vscode-ext-opencode/issues/156)) ([1b3e28f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/1b3e28ff4496b22c1df4a14008510733deec0384))
* **chat:** slash commands in the input box ([#198](https://github.com/KingOfKalk/vscode-ext-opencode/issues/198)) ([dbc2d5d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/dbc2d5d1415cefcd5c34ca6ab40ae0f7fb68a369))
* **context:** Send to OpenCode, context chips, menus and Fix with OpenCode ([#182](https://github.com/KingOfKalk/vscode-ext-opencode/issues/182)) ([f0cbb1e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/f0cbb1e82caa88682d7f5ef30a72577e478b0590))
* **permissions:** list and remove saved approvals and session grants ([#175](https://github.com/KingOfKalk/vscode-ext-opencode/issues/175)) ([a30c7be](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a30c7be405f76a67e8f4a529480d7a7beb2dad79))
* **permissions:** load a subagent's shell command for its permission card ([#157](https://github.com/KingOfKalk/vscode-ext-opencode/issues/157)) ([85bda89](https://github.com/KingOfKalk/vscode-ext-opencode/commit/85bda8996ae58b2f13197fc279901d6ed7c6017e))
* **permissions:** open saved approvals from the chat header menu ([#187](https://github.com/KingOfKalk/vscode-ext-opencode/issues/187)) ([6bb9afb](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6bb9afbf98485b1dccba6ae764f81d00be8135e0))
* **permissions:** session grants button in the input bar toolbar ([#183](https://github.com/KingOfKalk/vscode-ext-opencode/issues/183)) ([35deab3](https://github.com/KingOfKalk/vscode-ext-opencode/commit/35deab3f04ab9c928267389bf8ac4a2a33f945e3))
* **sessions:** rename, delete and compact sessions ([#181](https://github.com/KingOfKalk/vscode-ext-opencode/issues/181)) ([780433e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/780433e6d3c3c38a78377d135f8e1d72c179982d))


### Bug Fixes

* **api:** PickerCatalog.refresh() cancels the retry loop ([#210](https://github.com/KingOfKalk/vscode-ext-opencode/issues/210)) ([a0ac569](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a0ac569f601693b6f171805cbb119f5e8afabfd7))
* **chat:** context fill reads high after a compaction ([#211](https://github.com/KingOfKalk/vscode-ext-opencode/issues/211)) ([1165563](https://github.com/KingOfKalk/vscode-ext-opencode/commit/11655631aa0cad72dd46748610c4d5903c987a10))
* **chat:** context grants of adds lost on a reload stay sendable until the next add ([#212](https://github.com/KingOfKalk/vscode-ext-opencode/issues/212)) ([ba791b2](https://github.com/KingOfKalk/vscode-ext-opencode/commit/ba791b2192109785ff46892613fccb22b2d9df87))
* **instance:** clear message when the workspace path is too long on Windows ([#158](https://github.com/KingOfKalk/vscode-ext-opencode/issues/158)) ([e2c6d1e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/e2c6d1e15423bec88e26df6893d01ab52c798a33))
* **instance:** start a .cmd shim without the DEP0190 deprecation ([#154](https://github.com/KingOfKalk/vscode-ext-opencode/issues/154)) ([20b1754](https://github.com/KingOfKalk/vscode-ext-opencode/commit/20b175457b22fd83283a1d79023cf41a9d2529f8))
* **instance:** start the login terminal of a .cmd shim without handing the shim to VS Code as a shell ([#159](https://github.com/KingOfKalk/vscode-ext-opencode/issues/159)) ([3f54d31](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3f54d31006185cfd82df33d2877a661937eb3574))
* **instance:** the Windows stop never ends unrelated processes through a reused parent PID ([#153](https://github.com/KingOfKalk/vscode-ext-opencode/issues/153)) ([4d75b6c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/4d75b6c384516942498967bb7156fc956c659439))
* **l10n:** duplicate key command.approvals.show.title in package.nls files ([#208](https://github.com/KingOfKalk/vscode-ext-opencode/issues/208)) ([d37bc6a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d37bc6ad3a6cca8e966e6ccd18d8d3b6aee5410f))
* **sessions:** the Sessions view keeps the focus on a click ([#205](https://github.com/KingOfKalk/vscode-ext-opencode/issues/205)) ([6a5112c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6a5112cb5669a9c0221c856073da2c6343cd7b65))


### Code Refactoring

* **chat:** input bar foundation — toolbar layout, shared list, inline completion and key order ([#180](https://github.com/KingOfKalk/vscode-ext-opencode/issues/180)) ([630d327](https://github.com/KingOfKalk/vscode-ext-opencode/commit/630d327291b9d2b4f0b88254467cdad43ce9b9cb))


### Tests

* **contract:** probe the v0.4.0 routes before building on them ([#176](https://github.com/KingOfKalk/vscode-ext-opencode/issues/176)) ([8311de8](https://github.com/KingOfKalk/vscode-ext-opencode/commit/8311de8fe3e8f275c46d39f88e17f23b8f31e1f3))
* **e2e:** the history step checks its long lines after the in-view recheck; the 60-field focus test is fast ([#152](https://github.com/KingOfKalk/vscode-ext-opencode/issues/152)) ([fea687e](https://github.com/KingOfKalk/vscode-ext-opencode/commit/fea687e1d7881df6f910ce0756fe3da497880094))
* **e2e:** the shell-pending step with 1000 patterns stays under its time limit ([#162](https://github.com/KingOfKalk/vscode-ext-opencode/issues/162)) ([b5bd4ec](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b5bd4ec052b9e4c3c86920c74797eda3b31c5d77))
* **webview:** the 1000-message scroll-up rendering test stays under its time limit on CI ([#209](https://github.com/KingOfKalk/vscode-ext-opencode/issues/209)) ([14d5546](https://github.com/KingOfKalk/vscode-ext-opencode/commit/14d5546fbdb01c3cd961c3c9da90af680293f188))

## [0.3.0](https://github.com/KingOfKalk/vscode-ext-opencode/compare/v0.2.0...v0.3.0) (2026-12-05)


### Features

* **chat:** a green check mark after Copy ([#112](https://github.com/KingOfKalk/vscode-ext-opencode/issues/112)) ([0684972](https://github.com/KingOfKalk/vscode-ext-opencode/commit/0684972ae8e643a829fac7669e48b475c270759c))
* **chat:** answer questions and forms in the chat editor ([#126](https://github.com/KingOfKalk/vscode-ext-opencode/issues/126)) ([935aa58](https://github.com/KingOfKalk/vscode-ext-opencode/commit/935aa58b6cef82b5803c30d13f581419f2ff0b54))
* **chat:** line numbers in code blocks, never copied ([#75](https://github.com/KingOfKalk/vscode-ext-opencode/issues/75)) ([4555a2a](https://github.com/KingOfKalk/vscode-ext-opencode/commit/4555a2aefd6f0d5c0800e8714dcd9b0d0849bcd2))
* **instance:** mark interrupted sessions, continue them, and stop or restart the server ([#122](https://github.com/KingOfKalk/vscode-ext-opencode/issues/122)) ([298585f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/298585fc2e786e5bcfcd32ccc6a638356b04f65b))
* **permissions:** allow a request for the rest of the session ([#136](https://github.com/KingOfKalk/vscode-ext-opencode/issues/136)) ([7b0c49c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7b0c49cf7a02d2175b84f282e88b957b76bf2802))
* **permissions:** answer permission requests in the chat editor ([#93](https://github.com/KingOfKalk/vscode-ext-opencode/issues/93)) ([58b847c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/58b847c969593561bfcf5a0006e8886ff3d33032))
* **permissions:** group many pending requests, Allow all, never hide a card ([#101](https://github.com/KingOfKalk/vscode-ext-opencode/issues/101)) ([0b5030c](https://github.com/KingOfKalk/vscode-ext-opencode/commit/0b5030cbe00bb68140fa493cb5979fd8f1f3b588))
* **permissions:** unattended approval mode per session ([#118](https://github.com/KingOfKalk/vscode-ext-opencode/issues/118)) ([27116a2](https://github.com/KingOfKalk/vscode-ext-opencode/commit/27116a2ed783a0de16f973f9f6efc7b35d33a439))
* **statusbar:** show who is waiting: counts, badge, Quick Pick and notifications ([#92](https://github.com/KingOfKalk/vscode-ext-opencode/issues/92)) ([3852c8d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3852c8d116da5cbc12a6b00ec94b81d4202bc7f3))
* **webview:** one line between answer steps ([#116](https://github.com/KingOfKalk/vscode-ext-opencode/issues/116)) ([ff839a3](https://github.com/KingOfKalk/vscode-ext-opencode/commit/ff839a34fd1b505a542e37b25f57b605e872130b))


### Bug Fixes

* an "OC" icon for the extension instead of the terminal prompt ([#134](https://github.com/KingOfKalk/vscode-ext-opencode/issues/134)) ([17c6b91](https://github.com/KingOfKalk/vscode-ext-opencode/commit/17c6b91d8de598a702daa048760612f9e173c314))
* **chat:** align the chat editor on one layout grid of half a line ([#149](https://github.com/KingOfKalk/vscode-ext-opencode/issues/149)) ([80517e4](https://github.com/KingOfKalk/vscode-ext-opencode/commit/80517e4c640812cc11dedbf233bc92c0dc05f89c))
* **chat:** Dismiss and Deny open a step of their own inside the card ([#147](https://github.com/KingOfKalk/vscode-ext-opencode/issues/147)) ([1901676](https://github.com/KingOfKalk/vscode-ext-opencode/commit/19016761c1fb702c3e15f04468f032f59f566c85))
* **chat:** equal space above and below the text of a quote ([#100](https://github.com/KingOfKalk/vscode-ext-opencode/issues/100)) ([ae0f265](https://github.com/KingOfKalk/vscode-ext-opencode/commit/ae0f265fd3b574a4f9e44d1d4da83a142e162d24))
* **chat:** history content ends on the same right edge as the input area ([#151](https://github.com/KingOfKalk/vscode-ext-opencode/issues/151)) ([16bde37](https://github.com/KingOfKalk/vscode-ext-opencode/commit/16bde37e2dd3b245b58be19c2c24aef424a96efe))
* **chat:** keep focus rings whole in the pending card list ([#129](https://github.com/KingOfKalk/vscode-ext-opencode/issues/129)) ([656642f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/656642fd6c601730a2b4a0d3c33af5f868999e75))
* **chat:** more space between the questions of a form card and before its actions ([#131](https://github.com/KingOfKalk/vscode-ext-opencode/issues/131)) ([2730bb5](https://github.com/KingOfKalk/vscode-ext-opencode/commit/2730bb5210fb73931f56bbbd6d5ba73af832e0b0))
* **chat:** outline the history only on keyboard focus ([#91](https://github.com/KingOfKalk/vscode-ext-opencode/issues/91)) ([5370816](https://github.com/KingOfKalk/vscode-ext-opencode/commit/5370816932cbcccf9bffe01cec52ffde95c7fd1d))
* **chat:** the history no longer renders without end and hangs the page ([#139](https://github.com/KingOfKalk/vscode-ext-opencode/issues/139)) ([53906e1](https://github.com/KingOfKalk/vscode-ext-opencode/commit/53906e10761dd801b1df8bd56da676d877ae8bf0))
* **chat:** tool row says "Waiting for you" while it waits for a permission ([#96](https://github.com/KingOfKalk/vscode-ext-opencode/issues/96)) ([ff4be63](https://github.com/KingOfKalk/vscode-ext-opencode/commit/ff4be6334071f935a90c9b6500a9be30c05f8728))
* **instance:** lifecycle tests on Windows and macOS ([#123](https://github.com/KingOfKalk/vscode-ext-opencode/issues/123)) ([b25c2e9](https://github.com/KingOfKalk/vscode-ext-opencode/commit/b25c2e9399b6e4f06848c999271690b30f7baf8d))
* **permissions:** the permission card shows the whole shell command ([#143](https://github.com/KingOfKalk/vscode-ext-opencode/issues/143)) ([f813fb1](https://github.com/KingOfKalk/vscode-ext-opencode/commit/f813fb1cb4784581d0c625a5ea69bd7c4d17acf8))
* **sessions:** the Sessions view jumps to a session chosen from the Status Bar list ([#121](https://github.com/KingOfKalk/vscode-ext-opencode/issues/121)) ([7b3dc01](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7b3dc01c89f3f80c32c88b31c2c27a4aa68d18a1))
* **statusbar:** more space between the parts of the Status Bar item ([#148](https://github.com/KingOfKalk/vscode-ext-opencode/issues/148)) ([4b91a94](https://github.com/KingOfKalk/vscode-ext-opencode/commit/4b91a94a1d221789c27176264438c9138a8edb1d))
* **webview:** readable contrast in every theme, high-contrast themes in the E2E tests ([#105](https://github.com/KingOfKalk/vscode-ext-opencode/issues/105)) ([d69bf54](https://github.com/KingOfKalk/vscode-ext-opencode/commit/d69bf548289ed0c34e0dbd22b6f0759279ae8fad))
* **webview:** visible hover on every button in high-contrast themes, icon contrast checked ([#114](https://github.com/KingOfKalk/vscode-ext-opencode/issues/114)) ([39da075](https://github.com/KingOfKalk/vscode-ext-opencode/commit/39da07508faab2e26c79a84397b8c9871715afc6))


### Documentation

* **ui:** labelled screenshots of every chat editor element ([#113](https://github.com/KingOfKalk/vscode-ext-opencode/issues/113)) ([c5e845b](https://github.com/KingOfKalk/vscode-ext-opencode/commit/c5e845bbd7d78afda30213459993a2aa72aad12d))


### Tests

* **contract:** anchor negative checks on events, not on stream marks taken after API calls ([#111](https://github.com/KingOfKalk/vscode-ext-opencode/issues/111)) ([14fcee0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/14fcee018634fb050448851c82a9f51749114dcc))
* **contract:** count the queue probe from the turn's started event, not the stream position ([#104](https://github.com/KingOfKalk/vscode-ext-opencode/issues/104)) ([9982677](https://github.com/KingOfKalk/vscode-ext-opencode/commit/998267707b83cec981d51f0e1d473b80edd8d027))
* **contract:** probe the permission, form, metadata and restart behaviour v0.3.0 builds on ([#88](https://github.com/KingOfKalk/vscode-ext-opencode/issues/88)) ([3d91eea](https://github.com/KingOfKalk/vscode-ext-opencode/commit/3d91eeaae3387cd697ed92f5c308c3aca175d84e))
* **contract:** wait for the model of a config provider ([#74](https://github.com/KingOfKalk/vscode-ext-opencode/issues/74)) ([9bf00d3](https://github.com/KingOfKalk/vscode-ext-opencode/commit/9bf00d39c1dce4294691ded641d48a48626de1b0))
* **instance:** make Lifecycle (windows) reliable ([#142](https://github.com/KingOfKalk/vscode-ext-opencode/issues/142)) ([a5d62ee](https://github.com/KingOfKalk/vscode-ext-opencode/commit/a5d62ee2333d5c49c0cb5add2e23acc00fcc0a04))


### Build System

* **deps:** override minimatch for @vscode/vsce to 11.0.10 ([#103](https://github.com/KingOfKalk/vscode-ext-opencode/issues/103)) ([7ba459f](https://github.com/KingOfKalk/vscode-ext-opencode/commit/7ba459fe1b6a0df3b1a27ee77fb9c1b2ec4cb8b0))
* dev build with dev-only commands, leak guard in check-vsix ([#119](https://github.com/KingOfKalk/vscode-ext-opencode/issues/119)) ([350a5c0](https://github.com/KingOfKalk/vscode-ext-opencode/commit/350a5c0d31a0ed63160c6508506234224d247d23))


### Continuous Integration

* E2E job with Playwright: CSP, axe and screenshots with a loud test palette ([#95](https://github.com/KingOfKalk/vscode-ext-opencode/issues/95)) ([6283a06](https://github.com/KingOfKalk/vscode-ext-opencode/commit/6283a06d6c3d2e97d765b4d329b59831f767675f))
* **instance:** lifecycle tests on Linux ([#128](https://github.com/KingOfKalk/vscode-ext-opencode/issues/128)) ([4e9e12d](https://github.com/KingOfKalk/vscode-ext-opencode/commit/4e9e12d846079f6b61d729ca7b6e7d69e09dbc67))
* Integration job in a real VS Code with OpenCode and the mock LLM ([#89](https://github.com/KingOfKalk/vscode-ext-opencode/issues/89)) ([9a9bc15](https://github.com/KingOfKalk/vscode-ext-opencode/commit/9a9bc1588b101b096268c061aa230d61d7e934c2))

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
