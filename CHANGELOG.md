# Changelog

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
