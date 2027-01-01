# Changelog

## [0.12.1](https://github.com/kuenobaikbanget/opspilot/compare/v0.12.0...v0.12.1) (2027-01-01)


### Bug Fixes

* bump transitive ws to 8.23.2 for audit ([9efadda](https://github.com/kuenobaikbanget/opspilot/commit/9efaddacbc945349947d1db10d9f2f8bd229fbc0))
* bump transitive ws to 8.23.2 for audit ([d15062e](https://github.com/kuenobaikbanget/opspilot/commit/d15062e09d7fd8e7e20210e726a29209ccd239d7))
* bump transitive ws to 8.23.4 for audit ([8b5be95](https://github.com/kuenobaikbanget/opspilot/commit/8b5be9597bc2d146a1c12cda61e971d876643467))
* bump transitive ws to 8.23.4 for audit ([a258f66](https://github.com/kuenobaikbanget/opspilot/commit/a258f668a138069cb3cd15f840490cd4f6ccb32f))

## [0.12.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.11.0...v0.12.0) (2026-12-30)


### Features

* **security:** add dashboard triage workflow, server-side filters, and overview/host visibility ([6912894](https://github.com/kuenobaikbanget/opspilot/commit/69128949505b9815f34ed2111e05560e0f86f9ba))


### Bug Fixes

* **security:** validate event deep-link UUID, clear draft triage note on switch, and refresh summary ([36fe1e4](https://github.com/kuenobaikbanget/opspilot/commit/36fe1e4bd3575bd818dce24c1516adbd80e42976))

## [0.11.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.10.0...v0.11.0) (2026-12-30)


### Features

* **security:** add security alert notifications and AI assistant security tools ([ecfc7ae](https://github.com/kuenobaikbanget/opspilot/commit/ecfc7ae44b9fd86a8a82b64e4ac45873616f68b3))

## [0.10.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.9.0...v0.10.0) (2026-12-30)


### Features

* **agent:** add durable security event queue and persistent FIM/port-drift baselines ([a98d631](https://github.com/kuenobaikbanget/opspilot/commit/a98d631358df13155f552bd866215389022198ef))

## [0.9.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.8.0...v0.9.0) (2026-12-27)


### Features

* add opt-in IDS and security monitoring ([4a33d81](https://github.com/kuenobaikbanget/opspilot/commit/4a33d819ac8edb25eb41ef5d9a7ddc18d6c4ec0b))
* add Stage 1 IDS & security monitoring foundation ([80005ed](https://github.com/kuenobaikbanget/opspilot/commit/80005eddb4ed5d004f88bc7836a1bc651ccc9621))
* **agent:** add opt-in security collectors and IDS adapters ([6cb63e7](https://github.com/kuenobaikbanget/opspilot/commit/6cb63e7797abeae53825c0ada7c367565bf9a01b))
* **web:** add security monitoring dashboard and IDS deployment docs ([8ac97ae](https://github.com/kuenobaikbanget/opspilot/commit/8ac97aebbb6d2e1976df881babbf40574a33b5ca))


### Bug Fixes

* **security:** fix CrowdSec LAPI polling window/drain and atomic manual escalation ([e640a9f](https://github.com/kuenobaikbanget/opspilot/commit/e640a9fb6d8ee7f66b35bf07a697110949e48b8e))

## [0.8.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.7.0...v0.8.0) (2026-12-21)


### Features

* **web:** deep-link assistant citations to cited fleet items ([8706329](https://github.com/kuenobaikbanget/opspilot/commit/87063296a622fe5abf24ac86bc26ec2a1c9d76f5))
* **web:** deep-link assistant citations to the cited fleet items ([62119ba](https://github.com/kuenobaikbanget/opspilot/commit/62119ba9f7bb5cd881d6e92c2373ab85fcc95da0))


### Bug Fixes

* **agent:** stop and join telemetry sampler and connection goroutines on shutdown ([2c71911](https://github.com/kuenobaikbanget/opspilot/commit/2c719114c1c06da7969904f2639d39267c1228c6))
* **hub:** audit provider stream aborts as assistant.chat.aborted ([2514eae](https://github.com/kuenobaikbanget/opspilot/commit/2514eae343c9a4a5bb73f1723a431dfc6393601e))
* **hub:** harden assistant chat orchestrator and add descending chat history index ([5ee1bc0](https://github.com/kuenobaikbanget/opspilot/commit/5ee1bc09aae667a19eca3f90b003666841191356))
* **hub:** harden assistant chat orchestrator and add descending chat history index ([7f693a0](https://github.com/kuenobaikbanget/opspilot/commit/7f693a0b09beb118afe9bb3b81e29c69cf36e332))
* **web:** guard citation deep-link effects against relocking and premature abort ([f0b59ea](https://github.com/kuenobaikbanget/opspilot/commit/f0b59ea8e142c7de40fff9864492f8cf158c5418))

## [0.7.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.6.0...v0.7.0) (2026-12-18)


### Features

* **ai:** add Phase 1 assistant DB schema, contracts, and skills/persona API ([5a8ec11](https://github.com/kuenobaikbanget/opspilot/commit/5a8ec119eaaa8916db867576d35d011907923110))
* **ai:** add Phase 2A streaming chat and tool-calling provider adapters ([a13f882](https://github.com/kuenobaikbanget/opspilot/commit/a13f882d340dc9bc4654975e557b82852293774f))
* **ai:** add Phase 2B read-only chat tool registry and executor ([fe1045b](https://github.com/kuenobaikbanget/opspilot/commit/fe1045ba5586f65cb25f2235a4c8c737484da572))
* **ai:** add Phase 2C Hub chat threads API and SSE streaming orchestrator ([c262cdb](https://github.com/kuenobaikbanget/opspilot/commit/c262cdbd18f9c6b2ce5f72eed84d9da10d8b3a85))
* **ai:** add streaming AI assistant chat, persona settings, and skills registry ([2fa35ca](https://github.com/kuenobaikbanget/opspilot/commit/2fa35ca1f9ef9998eee6d97e49d331d7863483ae))
* **web:** add Phase 3 /assistant streaming chat and /skills manager UI ([7ce8f70](https://github.com/kuenobaikbanget/opspilot/commit/7ce8f70e2ff8966d1b0483271d1c997072619645))


### Bug Fixes

* **assistant:** address PR [#64](https://github.com/kuenobaikbanget/opspilot/issues/64) review findings ([67a405d](https://github.com/kuenobaikbanget/opspilot/commit/67a405d76d9df24f4044bacf9317d3a4db3f24de))
* **hub:** harden assistant skill slug conflicts and path decoding ([9a0798f](https://github.com/kuenobaikbanget/opspilot/commit/9a0798fa537b8b7046e488992afe362e67f1d165))
* **hub:** serialize Postgres text[] literals for skills and fix turn-7 test timestamps ([3805b47](https://github.com/kuenobaikbanget/opspilot/commit/3805b47c8d86f165db45e30b028cca93fafdaf86))

## [0.6.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.5.0...v0.6.0) (2026-12-13)


### Features

* **web:** add auto-hiding overlay scrollbar ([b10055d](https://github.com/kuenobaikbanget/opspilot/commit/b10055df728c39774f2191b33ee055d3094fc45e))
* **web:** apply smoke glass blur to dock navbar, popovers, and command palette ([54f6814](https://github.com/kuenobaikbanget/opspilot/commit/54f6814cbb514c436b4b2732bc1f56e2bcaad461))


### Bug Fixes

* **web:** fix overlay scrollbar pointer-events media query and edge hide state ([14d7c7a](https://github.com/kuenobaikbanget/opspilot/commit/14d7c7a833837aa298caf9d2234962f5c089edf6))
* **web:** prevent overview ASCII reveal flash and add smoke glass navbar ([ee207c2](https://github.com/kuenobaikbanget/opspilot/commit/ee207c2685a6dfc9da974764a693b5de99b5edeb))
* **web:** prevent plain-to-ascii flash on overview load and sync pressure reveals ([d759261](https://github.com/kuenobaikbanget/opspilot/commit/d759261c5a7a7aba3bf48bf6d5b2611f9d5bea17))

## [0.5.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.4.0...v0.5.0) (2026-12-12)


### Features

* **web:** split island dock navbar ([422025c](https://github.com/kuenobaikbanget/opspilot/commit/422025c05a70927155bfaa374ac4107d6e674f75))
* **web:** split island dock navbar (variation C) ([1c80007](https://github.com/kuenobaikbanget/opspilot/commit/1c80007f9f1dec7bb13550382a8e68adce7a839b))


### Bug Fixes

* **web:** close sibling dock popovers and restore focus on Escape ([cd21273](https://github.com/kuenobaikbanget/opspilot/commit/cd21273aed9755f97041111b3703cc5b9f635667))

## [0.4.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.3.0...v0.4.0) (2026-12-12)


### Features

* **agent:** add top_processes, oom_events and docker_logs read-only diagnostics ([e39e900](https://github.com/kuenobaikbanget/opspilot/commit/e39e9006b407c150e80bc96cdf2a9bc87517570a))
* **agent:** add top_processes, oom_events and docker_logs read-only diagnostics ([f10556f](https://github.com/kuenobaikbanget/opspilot/commit/f10556f02488eb9235a9ec0401874e75ac7e41ad))


### Bug Fixes

* **diagnostics:** bound agent output, raise LLM evidence limit, and normalize tool: priority sources ([1f2a571](https://github.com/kuenobaikbanget/opspilot/commit/1f2a571c9b83e8ff85c2c1eae2a48adcc111bd31))
* **diagnostics:** use shared tail capture for docker_logs, recent_logs, and oom_events ([f77382b](https://github.com/kuenobaikbanget/opspilot/commit/f77382bd8704d8e0cc7426a71887e10b3a6aa9e0))
* **web:** align workspace dock with monochrome console theme ([6284726](https://github.com/kuenobaikbanget/opspilot/commit/628472656e01a0231ec4221b409db52a6b114fd8))
* **web:** align workspace dock with monochrome console theme ([a6e967b](https://github.com/kuenobaikbanget/opspilot/commit/a6e967b4ed452fef8c88d41c3b8d3223b8b42b32))
* **web:** deduplicate host systemd polling and lighten overview reveals ([1705ba0](https://github.com/kuenobaikbanget/opspilot/commit/1705ba0ffb3744b78af15bb227a460fc783bcc47))
* **web:** preserve systemd snapshot on refresh and defer pressure wave until reveal ([0fffe88](https://github.com/kuenobaikbanget/opspilot/commit/0fffe88db25655363003b0992b7a1823137ac900))
* **web:** unify overview ascii reveal and match pressure track animation ([15189b6](https://github.com/kuenobaikbanget/opspilot/commit/15189b6cae263a936d92b337cbc47c6322d6b28c))
* **web:** unify overview ascii reveal, pressure track animation, and systemd polling ([303ae17](https://github.com/kuenobaikbanget/opspilot/commit/303ae176eb4464f4c01300471cdfe22a8e018883))

## [0.3.0](https://github.com/kuenobaikbanget/opspilot/compare/v0.2.0...v0.3.0) (2026-12-11)


### Features

* **phase3-wave2:** multi-hub shared state, telemetry resource accounting, agent transport hardening ([c08394e](https://github.com/kuenobaikbanget/opspilot/commit/c08394e915f6adcd99d4d447caf643c15fb83dd0))
* **phase4-wave2:** diagnostic sanitization/minimization, evidence retention guard, compromised-agent matrix ([236cff7](https://github.com/kuenobaikbanget/opspilot/commit/236cff79f8d3795d6c7abd8202e3279d11aec85f))
* **security:** add diagnostic sanitization, evidence retention guard, and compromised-agent matrix ([7625996](https://github.com/kuenobaikbanget/opspilot/commit/7625996599b051912ec9a32ee5ea4d0a70658744))
* **transport:** add shared rate limiting, telemetry quotas, and replay/TTL hardening ([ba4cfa3](https://github.com/kuenobaikbanget/opspilot/commit/ba4cfa3ab72834fe7f555c3946d3e2fda4fac435))


### Bug Fixes

* **agent:** bump Go to 1.27.5 and x/net to v0.65.0 ([b0f47ff](https://github.com/kuenobaikbanget/opspilot/commit/b0f47ffa6573b30f3288e55774ff3fba64bb471d))
* **agent:** bump Go to 1.27.5 and x/net to v0.65.0 for govulncheck ([c2548df](https://github.com/kuenobaikbanget/opspilot/commit/c2548df547d76274b118db8ceb90e85a0d72c4d3))
* **ai,hub:** fix sanitizeText NUL/OSC counting and recent_logs tail preservation ([f209589](https://github.com/kuenobaikbanget/opspilot/commit/f209589a20a080803fe958c0109d452f24760bf7))
* **hub:** allow 1 KiB websocket headroom so oversized frames return 1009 across Bun versions ([474b1b7](https://github.com/kuenobaikbanget/opspilot/commit/474b1b7af307d6bf861d513b1b899c926471e158))
* **release:** align Release Please tags with v* and clear autorelease pending label ([ea72665](https://github.com/kuenobaikbanget/opspilot/commit/ea72665a7cb33c9267e6c22c8b3e33f6d4852ea8))
* **release:** align Release Please tags with v* and clear autorelease pending label ([ead0593](https://github.com/kuenobaikbanget/opspilot/commit/ead059300526cc879b4f442eb6b302730826ec42))
* **release:** validate HTTP status when updating release PR labels ([2815eef](https://github.com/kuenobaikbanget/opspilot/commit/2815eefa84dc269e9e78668e31ac578fd1f53ca4))
* **transport:** harden backfill pacing, quota reset, rate-limit upsert, and v3 replay enforcement ([d331bdf](https://github.com/kuenobaikbanget/opspilot/commit/d331bdfa397100731b775e51c99b6df4b4d1c80a))

## [0.2.0](https://github.com/kuenobaikbanget/opspilot/compare/opspilot-v0.1.0...opspilot-v0.2.0) (2026-12-10)


### Features

* **agent:** add a separate host_signals frame for local host readings ([f589ee7](https://github.com/kuenobaikbanget/opspilot/commit/f589ee7631c0b298bfd786c853796afa7076666f))
* **agent:** negotiate workload inventory through hello_ack ([1a704b5](https://github.com/kuenobaikbanget/opspilot/commit/1a704b5effde842569b245590bb2ad5bc902ec51))
* **agent:** unify inventory, host signals, and fixed diagnostics ([c1b5016](https://github.com/kuenobaikbanget/opspilot/commit/c1b5016358eee561c90da43547723593d56fe124))
* keep workload inventory as the only host_services writer ([51fc53d](https://github.com/kuenobaikbanget/opspilot/commit/51fc53dc0d830051512d5b32b7b7bc4ce15e2f10))
* **notifications:** add encrypted outbound alert notifications ([d7eef06](https://github.com/kuenobaikbanget/opspilot/commit/d7eef06d5efdb9c04ebd8fbc56be7cc249ae13e4))
* **notifications:** outbound alert notifications (Phase 2 / PR 2) ([8dabd87](https://github.com/kuenobaikbanget/opspilot/commit/8dabd87872708cd40367114b58079c8318a82e41))


### Bug Fixes

* address PR [#45](https://github.com/kuenobaikbanget/opspilot/issues/45) review findings across agent, hub, contracts, and web ([0597203](https://github.com/kuenobaikbanget/opspilot/commit/059720382418f043b581630e04c6352a27fe00fb))
* address PR [#46](https://github.com/kuenobaikbanget/opspilot/issues/46) review findings for systemd diagnostic planning and host signals freshness ([dff3a66](https://github.com/kuenobaikbanget/opspilot/commit/dff3a667a68777c982e85daf7895e1ba0317588e))
* **agent:** deepen disk, port, and log diagnostics with fixed argv ([4dafc6a](https://github.com/kuenobaikbanget/opspilot/commit/4dafc6af963632aa881375d8d3616a275ff60e95))
* **agent:** emit disabled inventory and queue a metric on connect ([44777bf](https://github.com/kuenobaikbanget/opspilot/commit/44777bfc8e6d6b62360179c5374bc6f9141c1e20))
* **ci:** seed temporary .env from .env.example for docker compose config validation ([7851872](https://github.com/kuenobaikbanget/opspilot/commit/7851872784b377e5d113f54032ad8e3f2d7fd243))
* **deploy,agent:** copy hub modules in worker image and persist agent queue beside identity ([73ff64d](https://github.com/kuenobaikbanget/opspilot/commit/73ff64d2ebc6b33f0774d7b5ab16507beb8514ad))
* **notifications:** address PR [#49](https://github.com/kuenobaikbanget/opspilot/issues/49) review findings ([a72e1ba](https://github.com/kuenobaikbanget/opspilot/commit/a72e1ba2c80f6b7563d35620f389b43daab79c71))
* **pr-48:** document Compose ALLOWED_ORIGIN and fail-closed BACKUP_ENCRYPT validation ([50d3642](https://github.com/kuenobaikbanget/opspilot/commit/50d36428a1d93ccbcb19f32d51ac284c486c0ce9))
* **release:** use sbom-action file input, attestations permission, and cosign legacy outputs ([6c65a29](https://github.com/kuenobaikbanget/opspilot/commit/6c65a291ee1865dbac3e2828cb51dad195ab4b80))
* **tests:** eliminate global module mock leaks and align PR [#46](https://github.com/kuenobaikbanget/opspilot/issues/46) integration tests ([6c2559c](https://github.com/kuenobaikbanget/opspilot/commit/6c2559ca3fb2dfa1728583f4141ad93df927eff7))
