# Changelog

## [0.9.0](https://github.com/orcher-io/sdk-ts/compare/v0.8.2...v0.9.0) (2027-01-01)


### ⚠ BREAKING CHANGES

* **testing:** follow the workflow id reuse policy in the test environment ([#194](https://github.com/orcher-io/sdk-ts/issues/194))
* say whether an event came in waitForEventWithTimeout ([#193](https://github.com/orcher-io/sdk-ts/issues/193))
* take every duration as a Duration ([#189](https://github.com/orcher-io/sdk-ts/issues/189))
* **client:** read the server URL, namespace and API key from the environment ([#188](https://github.com/orcher-io/sdk-ts/issues/188))

### Features

* **client:** name an update's id with updateId ([#195](https://github.com/orcher-io/sdk-ts/issues/195)) ([227a034](https://github.com/orcher-io/sdk-ts/commit/227a034bb00050b37c999021b5b28a5193e27601))
* **client:** read the server URL, namespace and API key from the environment ([#188](https://github.com/orcher-io/sdk-ts/issues/188)) ([31049d6](https://github.com/orcher-io/sdk-ts/commit/31049d6032eafd47085699510b90a658f1b4f0be))
* say whether an event came in waitForEventWithTimeout ([#193](https://github.com/orcher-io/sdk-ts/issues/193)) ([e29bacf](https://github.com/orcher-io/sdk-ts/commit/e29bacf159e899261388b60110a4661ec7237a14))
* take every duration as a Duration ([#189](https://github.com/orcher-io/sdk-ts/issues/189)) ([8197485](https://github.com/orcher-io/sdk-ts/commit/819748503f4ad5d0eca5ea38f346692d2dd7b98c))
* **testing:** follow the workflow id reuse policy in the test environment ([#194](https://github.com/orcher-io/sdk-ts/issues/194)) ([b21bcab](https://github.com/orcher-io/sdk-ts/commit/b21bcabd5c0d53ff109af24ac64a547363bad0e8))
* **testing:** record restartFresh requests in workflow traces ([#192](https://github.com/orcher-io/sdk-ts/issues/192)) ([3f7a691](https://github.com/orcher-io/sdk-ts/commit/3f7a691c6069b92c81d776294db54bc3983f0eea))


### Bug Fixes

* **testing:** let a run that restarted fresh hand its workflow id to the next run ([#197](https://github.com/orcher-io/sdk-ts/issues/197)) ([d9e48ef](https://github.com/orcher-io/sdk-ts/commit/d9e48ef7bf2f5743db304d68a72e849a376a2a0e))
* **worker:** write control characters in logged values as escapes ([#198](https://github.com/orcher-io/sdk-ts/issues/198)) ([a5d44bc](https://github.com/orcher-io/sdk-ts/commit/a5d44bc00ea4b88e421b8f4595128baf58c852d9))

## [0.8.2](https://github.com/orcher-io/sdk-ts/compare/v0.8.1...v0.8.2) (2026-12-31)


### Features

* **logging:** send the core's log lines to the worker's logger ([#180](https://github.com/orcher-io/sdk-ts/issues/180)) ([42d6bc8](https://github.com/orcher-io/sdk-ts/commit/42d6bc86730ff0adceccb108fa112b2b2fe61c0e))
* **worker:** wrap workflows, tasks and actor operations in interceptors, as in Go ([#177](https://github.com/orcher-io/sdk-ts/issues/177)) ([f941be9](https://github.com/orcher-io/sdk-ts/commit/f941be9fd421f794accf38e49d320c71fe59d91f))
* **workflow:** let a task call set its own retry policy ([#179](https://github.com/orcher-io/sdk-ts/issues/179)) ([8662d2f](https://github.com/orcher-io/sdk-ts/commit/8662d2f42c48eb646595397a680a0121b5348442))


### Bug Fixes

* **deps:** move to sdk-core 0.30.0 ([#175](https://github.com/orcher-io/sdk-ts/issues/175)) ([e65b955](https://github.com/orcher-io/sdk-ts/commit/e65b955adbeedc619029cd6b4585b9af7ae8ffe1))
* **deps:** move to sdk-core 0.30.1 ([#181](https://github.com/orcher-io/sdk-ts/issues/181)) ([0e4b309](https://github.com/orcher-io/sdk-ts/commit/0e4b309e28567974600b4ef33f8b1087b3937596))
* **logging:** write the core's lines to stderr when no worker runs ([#183](https://github.com/orcher-io/sdk-ts/issues/183)) ([089b9ed](https://github.com/orcher-io/sdk-ts/commit/089b9ed069badd8593981948ff062044177786ff))
* **worker:** log a failed task attempt as one line ([#182](https://github.com/orcher-io/sdk-ts/issues/182)) ([f2399cb](https://github.com/orcher-io/sdk-ts/commit/f2399cb5a7b9b4d5f3898d6b300adc3da469e0b6))

## [0.8.1](https://github.com/orcher-io/sdk-ts/compare/v0.8.0...v0.8.1) (2026-12-28)


### Bug Fixes

* give each event a workflow sends its own number ([#173](https://github.com/orcher-io/sdk-ts/issues/173)) ([9fa0a7d](https://github.com/orcher-io/sdk-ts/commit/9fa0a7d50790187701dd9646e317519905bc08fc))
* move to sdk-core 0.29.2 and run the shared contract scenarios in CI ([#172](https://github.com/orcher-io/sdk-ts/issues/172)) ([d9f252d](https://github.com/orcher-io/sdk-ts/commit/d9f252d39ebc6835005f1822e89d0f01d880690e))
* **testing:** run named sleeps and event deadlines on the test clock ([#169](https://github.com/orcher-io/sdk-ts/issues/169)) ([d8c2d6b](https://github.com/orcher-io/sdk-ts/commit/d8c2d6b028767cfced98b538535c56b9e42a625e))

## [0.8.0](https://github.com/orcher-io/sdk-ts/compare/v0.7.0...v0.8.0) (2026-12-28)


### ⚠ BREAKING CHANGES

* **workflow:** remove the session options nothing reads ([#166](https://github.com/orcher-io/sdk-ts/issues/166))

### Features

* **client:** read reset and pending run statuses, on sdk-core 0.29.0 ([#164](https://github.com/orcher-io/sdk-ts/issues/164)) ([acea062](https://github.com/orcher-io/sdk-ts/commit/acea062080b94ab6e9d1fdd58413357330f17836))
* **workflow:** remove the session options nothing reads ([#166](https://github.com/orcher-io/sdk-ts/issues/166)) ([ebff79b](https://github.com/orcher-io/sdk-ts/commit/ebff79bcb934555af971da73f2aaebe0f33753ee))


### Bug Fixes

* apply namespace retention and keep task results on graceful stop, on sdk-core 0.29.1 ([#170](https://github.com/orcher-io/sdk-ts/issues/170)) ([f8ae247](https://github.com/orcher-io/sdk-ts/commit/f8ae247f455fb400213c6ecedc2aef26d5980fec))

## [0.7.0](https://github.com/orcher-io/sdk-ts/compare/v0.6.0...v0.7.0) (2026-12-26)


### ⚠ BREAKING CHANGES

* **workflow:** remove the workflow version ([#160](https://github.com/orcher-io/sdk-ts/issues/160))

### Features

* **workflow:** remove the workflow version ([#160](https://github.com/orcher-io/sdk-ts/issues/160)) ([22fcd5e](https://github.com/orcher-io/sdk-ts/commit/22fcd5e8ae8a2978ed3bc1080ed35db7709ff6d0))


### Bug Fixes

* **workflow:** keep step ids of parallel branches on replay ([#158](https://github.com/orcher-io/sdk-ts/issues/158)) ([49a69e8](https://github.com/orcher-io/sdk-ts/commit/49a69e8a3c57eee2c0e924ff205d1c686e95ddba))
* **workflow:** keep what an update changed on replay ([#161](https://github.com/orcher-io/sdk-ts/issues/161)) ([b95634e](https://github.com/orcher-io/sdk-ts/commit/b95634e8b0e29fa469becef90e7ef3ff724712be))

## [0.6.0](https://github.com/orcher-io/sdk-ts/compare/v0.5.26...v0.6.0) (2026-12-26)


### Features

* **encryption:** let clients and workers reject unencrypted payloads ([#150](https://github.com/orcher-io/sdk-ts/issues/150)) ([4e98d58](https://github.com/orcher-io/sdk-ts/commit/4e98d58c5ef32bb21584096b708ae2cbbed310e2))
* use the names the other SDKs use ([#153](https://github.com/orcher-io/sdk-ts/issues/153)) ([031720e](https://github.com/orcher-io/sdk-ts/commit/031720eb052e8f8c756a66b0bf99efd479e27e38))


### Bug Fixes

* **client:** take isRetryable from sdk-core, as Go and Java do ([#155](https://github.com/orcher-io/sdk-ts/issues/155)) ([cf34091](https://github.com/orcher-io/sdk-ts/commit/cf340910458e92625aa1787ff2136032f9453e6d))
* **payload:** describe JSON that can't be read by its place alone ([#151](https://github.com/orcher-io/sdk-ts/issues/151)) ([afab85b](https://github.com/orcher-io/sdk-ts/commit/afab85b2a08c458dec98aff5bd86ba8a314f0dc8))

## [0.5.26](https://github.com/orcher-io/sdk-ts/compare/v0.5.25...v0.5.26) (2026-12-24)


### Features

* **deps:** move to orcher-sdk-core 0.28 ([#147](https://github.com/orcher-io/sdk-ts/issues/147)) ([bc2902a](https://github.com/orcher-io/sdk-ts/commit/bc2902a3cd5c72526b47aca7e12e64955c5f8830))
* record task usage and send headers with a task call ([#126](https://github.com/orcher-io/sdk-ts/issues/126)) ([aea1a90](https://github.com/orcher-io/sdk-ts/commit/aea1a90b644d146a0fba21d70e1c18650fac1c5a))
* run a task call under a provider rate limit ([#124](https://github.com/orcher-io/sdk-ts/issues/124)) ([72fd911](https://github.com/orcher-io/sdk-ts/commit/72fd911ae11abb693d61805ac9a52613af671904))
* **worker:** let a worker choose the stream transport ([#149](https://github.com/orcher-io/sdk-ts/issues/149)) ([56c0ef5](https://github.com/orcher-io/sdk-ts/commit/56c0ef59b432f36c91af5783807766dd2fdb0bca))
* write and read streams ([#127](https://github.com/orcher-io/sdk-ts/issues/127)) ([a5ed11b](https://github.com/orcher-io/sdk-ts/commit/a5ed11b24b52fc1927054f399616bcee418443cc))


### Bug Fixes

* **client:** report a run that restarted fresh as RestartedFresh ([#148](https://github.com/orcher-io/sdk-ts/issues/148)) ([6e08f96](https://github.com/orcher-io/sdk-ts/commit/6e08f96f261211a9075a02790e3d0fabd84d0e83))

## [0.5.25](https://github.com/orcher-io/sdk-ts/compare/v0.5.24...v0.5.25) (2026-12-20)


### Features

* guard a change to a workflow with ctx.patched(id) ([#117](https://github.com/orcher-io/sdk-ts/issues/117)) ([72dd71c](https://github.com/orcher-io/sdk-ts/commit/72dd71ca54a374f7e752bf6ee893034fea03ee64))
* let a task call, task() or @Task() set its dispatch priority ([#116](https://github.com/orcher-io/sdk-ts/issues/116)) ([df0b305](https://github.com/orcher-io/sdk-ts/commit/df0b305f8b0608a19c4dca7ff8493549ef9241e7))
* name the operation making an actor state write ([#110](https://github.com/orcher-io/sdk-ts/issues/110)) ([1000a3e](https://github.com/orcher-io/sdk-ts/commit/1000a3e3c76309f9c3fcb34d2dbd7e5f5049b7cf))
* record each ctx.execute closure's result as soon as it finishes ([#113](https://github.com/orcher-io/sdk-ts/issues/113)) ([636a382](https://github.com/orcher-io/sdk-ts/commit/636a38247144a1bc84f88f9d5ee5695794fba435))
* replayHistories checks workflow code against recorded runs ([#115](https://github.com/orcher-io/sdk-ts/issues/115)) ([0b2e24e](https://github.com/orcher-io/sdk-ts/commit/0b2e24ea87e5e6f7b0b0e6616bae31d787682295))
* **worker:** hold the live runs sdk-core says to, and drop the ones it releases ([#122](https://github.com/orcher-io/sdk-ts/issues/122)) ([4d2ec65](https://github.com/orcher-io/sdk-ts/commit/4d2ec657737494cf5d4acd3c902d7d02e620fba6))
* **worker:** live runs: hold a workflow's code between activations ([#119](https://github.com/orcher-io/sdk-ts/issues/119)) ([5d267d5](https://github.com/orcher-io/sdk-ts/commit/5d267d5df35ab09a438785d5271c91f2bda1b6f6))
* **worker:** report the event loop's delay, and stop claiming work over a limit ([#123](https://github.com/orcher-io/sdk-ts/issues/123)) ([3119b6e](https://github.com/orcher-io/sdk-ts/commit/3119b6e3f72f08f7fe825054614c17ba24caf0ae))
* **worker:** run verify activations for release checks ([#120](https://github.com/orcher-io/sdk-ts/issues/120)) ([85d0e45](https://github.com/orcher-io/sdk-ts/commit/85d0e45724f855f41ed900cf73d3ea960724c331))


### Bug Fixes

* **worker:** log a task's own error as its failure, not as a DI failure ([#121](https://github.com/orcher-io/sdk-ts/issues/121)) ([e44c521](https://github.com/orcher-io/sdk-ts/commit/e44c521869bdbfb6aacb5d8d6905bb1c1a64baff))


### Performance

* **worker:** cut per-step logging and promise round trips ([#118](https://github.com/orcher-io/sdk-ts/issues/118)) ([5920268](https://github.com/orcher-io/sdk-ts/commit/59202683dfa7e0b1927d4bd1f849ccc2a11233a1))

## [0.5.24](https://github.com/orcher-io/sdk-ts/compare/v0.5.23...v0.5.24) (2026-12-11)


### Bug Fixes

* take sdk-core 0.23.5, which renews a workflow claim while its activation runs ([#102](https://github.com/orcher-io/sdk-ts/issues/102)) ([3eb1397](https://github.com/orcher-io/sdk-ts/commit/3eb1397bd346180a684efa98f6025c562467a99f)), closes [#101](https://github.com/orcher-io/sdk-ts/issues/101)

## [0.5.23](https://github.com/orcher-io/sdk-ts/compare/v0.5.22...v0.5.23) (2026-11-29)


### Bug Fixes

* a step that has to wait throws nothing into the workflow's code ([#96](https://github.com/orcher-io/sdk-ts/issues/96)) ([7f1de13](https://github.com/orcher-io/sdk-ts/commit/7f1de137cb699552dea225060737158071faa2ee)), closes [#25](https://github.com/orcher-io/sdk-ts/issues/25) [#89](https://github.com/orcher-io/sdk-ts/issues/89)
* say what a call answered from history called ([#94](https://github.com/orcher-io/sdk-ts/issues/94)) ([6186287](https://github.com/orcher-io/sdk-ts/commit/6186287d96df52ce1370fb3164c87c6d33e8e28a)), closes [#93](https://github.com/orcher-io/sdk-ts/issues/93)
* take sdk-core 0.23.4, which compares answered calls with the journal ([#98](https://github.com/orcher-io/sdk-ts/issues/98)) ([da85bcb](https://github.com/orcher-io/sdk-ts/commit/da85bcbfbdba816d39c90fd45ce98d164057c29c)), closes [#97](https://github.com/orcher-io/sdk-ts/issues/97)

## [0.5.22](https://github.com/orcher-io/sdk-ts/compare/v0.5.21...v0.5.22) (2026-11-28)


### Bug Fixes

* export the child and restart-fresh option types the calls take ([#91](https://github.com/orcher-io/sdk-ts/issues/91)) ([1dede3e](https://github.com/orcher-io/sdk-ts/commit/1dede3e446c4c72f4bfaea1dad82693ddc7c17c5)), closes [#11](https://github.com/orcher-io/sdk-ts/issues/11)

## [0.5.21](https://github.com/orcher-io/sdk-ts/compare/v0.5.20...v0.5.21) (2026-11-22)


### Features

* encrypt and compress payloads end to end ([#87](https://github.com/orcher-io/sdk-ts/issues/87)) ([c315d05](https://github.com/orcher-io/sdk-ts/commit/c315d057588715c113e137b9e1f367cc6ff5456c))

## [0.5.20](https://github.com/orcher-io/sdk-ts/compare/v0.5.19...v0.5.20) (2026-11-18)


### Features

* build on orcher-sdk-core 0.23.2 ([#83](https://github.com/orcher-io/sdk-ts/issues/83)) ([e6fd4c9](https://github.com/orcher-io/sdk-ts/commit/e6fd4c9e41cb6eae187efc317e1585d1cac184b1))

## [0.5.19](https://github.com/orcher-io/sdk-ts/compare/v0.5.18...v0.5.19) (2026-11-13)


### Bug Fixes

* report isReplaying only while the code re-runs what it already ran ([#81](https://github.com/orcher-io/sdk-ts/issues/81)) ([cc2d58b](https://github.com/orcher-io/sdk-ts/commit/cc2d58b817a5eb4bc00d3475df8e3acdad645b8c)), closes [#80](https://github.com/orcher-io/sdk-ts/issues/80)


### Documentation

* the banner follows the GitHub theme, not the computer's ([#77](https://github.com/orcher-io/sdk-ts/issues/77)) ([8c91aaa](https://github.com/orcher-io/sdk-ts/commit/8c91aaa0102d02cefa9ae6831f68eff11a379bdf))

## [0.5.18](https://github.com/orcher-io/sdk-ts/compare/v0.5.17...v0.5.18) (2026-11-03)


### Bug Fixes

* refuse several arguments rather than sending only the first ([#75](https://github.com/orcher-io/sdk-ts/issues/75)) ([c7bda9f](https://github.com/orcher-io/sdk-ts/commit/c7bda9fcb2bb41e269a4bf09f559f2de41d0c63c))

## [0.5.17](https://github.com/orcher-io/sdk-ts/compare/v0.5.16...v0.5.17) (2026-11-01)


### Features

* build on orcher-sdk-core 0.23.0 ([#72](https://github.com/orcher-io/sdk-ts/issues/72)) ([edeb293](https://github.com/orcher-io/sdk-ts/commit/edeb293249aa16661ef6776ab81b6ac7ac35e562))

## [0.5.16](https://github.com/orcher-io/sdk-ts/compare/v0.5.15...v0.5.16) (2026-11-01)


### Features

* build on orcher-sdk-core 0.22.1 ([#68](https://github.com/orcher-io/sdk-ts/issues/68)) ([4bfea09](https://github.com/orcher-io/sdk-ts/commit/4bfea092092327be0c1c16884fd232d0e73417e7))


### Changes

* send task heartbeats to the worker host encoded ([#71](https://github.com/orcher-io/sdk-ts/issues/71)) ([bb76d12](https://github.com/orcher-io/sdk-ts/commit/bb76d12b65060ccf7e36172e8168dac7c7e7bec6)), closes [#70](https://github.com/orcher-io/sdk-ts/issues/70)

## [0.5.15](https://github.com/orcher-io/sdk-ts/compare/v0.5.14...v0.5.15) (2026-10-24)


### Features

* run workflows bound to the kernel's step-id scheme ([#66](https://github.com/orcher-io/sdk-ts/issues/66)) ([4a95fc5](https://github.com/orcher-io/sdk-ts/commit/4a95fc5d101b9b597c3fc88c13ec221634250ad2)), closes [#35](https://github.com/orcher-io/sdk-ts/issues/35)

## [0.5.14](https://github.com/orcher-io/sdk-ts/compare/v0.5.13...v0.5.14) (2026-10-24)


### Features

* bound each client call with ClientConfig.timeout ([#63](https://github.com/orcher-io/sdk-ts/issues/63)) ([869da80](https://github.com/orcher-io/sdk-ts/commit/869da80c77934d87aafdd3a5ab413ec7b34bee35))
* make every client call through sdk-core's client protocol ([#65](https://github.com/orcher-io/sdk-ts/issues/65)) ([f8f30ad](https://github.com/orcher-io/sdk-ts/commit/f8f30ad95e8b39c1b46a5e8af70af3d200bbdf3e))

## [0.5.13](https://github.com/orcher-io/sdk-ts/compare/v0.5.12...v0.5.13) (2026-10-23)


### Features

* run on sdk-core 0.20 ([#61](https://github.com/orcher-io/sdk-ts/issues/61)) ([dbb3184](https://github.com/orcher-io/sdk-ts/commit/dbb3184c7db133e5995831c702f408ce0b7ed3a3))

## [0.5.12](https://github.com/orcher-io/sdk-ts/compare/v0.5.11...v0.5.12) (2026-10-21)


### Features

* expose the worker's measurements of the engine wire and its work ([#59](https://github.com/orcher-io/sdk-ts/issues/59)) ([b8206e1](https://github.com/orcher-io/sdk-ts/commit/b8206e1595440606d4240e6901e79fd1835fe5cf))
* move to sdk-core 0.19 ([#60](https://github.com/orcher-io/sdk-ts/issues/60)) ([38fd330](https://github.com/orcher-io/sdk-ts/commit/38fd3308ca0b1ef5ca142e91921f1ddb459a96cc))


### Bug Fixes

* leave a task retry policy's omitted delays to the kernel ([#57](https://github.com/orcher-io/sdk-ts/issues/57)) ([b41f8bc](https://github.com/orcher-io/sdk-ts/commit/b41f8bca0b1c70d9421b1fd87bc3afb5b5b163c0))

## [0.5.11](https://github.com/orcher-io/sdk-ts/compare/v0.5.10...v0.5.11) (2026-10-19)


### Bug Fixes

* mark a workflow failure non-retryable only when its code raised it so ([#54](https://github.com/orcher-io/sdk-ts/issues/54)) ([d22ee37](https://github.com/orcher-io/sdk-ts/commit/d22ee37c3822dbccf0848babff598293bdb0620c))
* send the calls a failing workflow made before it failed ([#56](https://github.com/orcher-io/sdk-ts/issues/56)) ([7ba2e79](https://github.com/orcher-io/sdk-ts/commit/7ba2e798a4ac526a4ddee4c1d4cb5d88c200a9eb))

## [0.5.10](https://github.com/orcher-io/sdk-ts/compare/v0.5.9...v0.5.10) (2026-10-18)


### Features

* let a child workflow and a restart-fresh set their retry policy ([#50](https://github.com/orcher-io/sdk-ts/issues/50)) ([b799d99](https://github.com/orcher-io/sdk-ts/commit/b799d99a5b0c85897b3910175f642977fb2dceac)), closes [#49](https://github.com/orcher-io/sdk-ts/issues/49)

## [0.5.9](https://github.com/orcher-io/sdk-ts/compare/v0.5.8...v0.5.9) (2026-10-17)


### Features

* expose a task failure's error type and whether it was cancelled ([#47](https://github.com/orcher-io/sdk-ts/issues/47)) ([0d8b4ae](https://github.com/orcher-io/sdk-ts/commit/0d8b4aeb79b782d5f87691b34ee024abf95f7d65))


### Bug Fixes

* deliver a cancellation by the kernel's order of outcomes ([#45](https://github.com/orcher-io/sdk-ts/issues/45)) ([d33f115](https://github.com/orcher-io/sdk-ts/commit/d33f11550c0a5177b78865bbb659eaaed7a2d5bc))

## [0.5.8](https://github.com/orcher-io/sdk-ts/compare/v0.5.7...v0.5.8) (2026-10-15)


### Features

* build on sdk-core 0.15 and carry restart timeouts and terminated-child reasons ([#41](https://github.com/orcher-io/sdk-ts/issues/41)) ([0c81187](https://github.com/orcher-io/sdk-ts/commit/0c81187a57d18c5b0aff7dec9e93550549d30211))


### Bug Fixes

* read a workflow run's attempt as the engine numbers it ([#44](https://github.com/orcher-io/sdk-ts/issues/44)) ([18f4af0](https://github.com/orcher-io/sdk-ts/commit/18f4af0dfb083bf44eaf2053d5aaa202b6a95002))
* send the default max attempts when a retry policy omits it ([#46](https://github.com/orcher-io/sdk-ts/issues/46)) ([1760822](https://github.com/orcher-io/sdk-ts/commit/176082207050bf7d9d46b70dbaea5f07d97c76bf))

## [0.5.7](https://github.com/orcher-io/sdk-ts/compare/v0.5.6...v0.5.7) (2026-10-14)


### Features

* run the worker on the shared worker host ([#39](https://github.com/orcher-io/sdk-ts/issues/39)) ([9e7ce19](https://github.com/orcher-io/sdk-ts/commit/9e7ce193c1dc8205974a814235ce12f1095ac156))
* run workflow activations from the kernel protocol ([#37](https://github.com/orcher-io/sdk-ts/issues/37)) ([398b66d](https://github.com/orcher-io/sdk-ts/commit/398b66dc29398c0103d271e3569a3a2602849846))

## [0.5.6](https://github.com/orcher-io/sdk-ts/compare/v0.5.5...v0.5.6) (2026-10-11)


### Bug Fixes

* accept heartbeatTimeout on the Task decorator and deprecate heartbeatInterval ([#31](https://github.com/orcher-io/sdk-ts/issues/31)) ([fabf579](https://github.com/orcher-io/sdk-ts/commit/fabf57927b4b1556a3fabcafccfb356342a4ecdd)), closes [#22](https://github.com/orcher-io/sdk-ts/issues/22) [#23](https://github.com/orcher-io/sdk-ts/issues/23)
* pass a single workflow or task input as one argument ([#29](https://github.com/orcher-io/sdk-ts/issues/29)) ([af1c015](https://github.com/orcher-io/sdk-ts/commit/af1c015a2dcf7831e64a4de21eff6ff7e8d026b1)), closes [#20](https://github.com/orcher-io/sdk-ts/issues/20)
* read the task and run ids the native worker sends ([#28](https://github.com/orcher-io/sdk-ts/issues/28)) ([64969ab](https://github.com/orcher-io/sdk-ts/commit/64969ab6e444f7651265cc79c7daeac7017d3b54)), closes [#19](https://github.com/orcher-io/sdk-ts/issues/19)
* register a Workflow class given to the worker under its declared name ([#30](https://github.com/orcher-io/sdk-ts/issues/30)) ([d01898a](https://github.com/orcher-io/sdk-ts/commit/d01898abbd08d54d9cac375509f210d36ccca03f)), closes [#21](https://github.com/orcher-io/sdk-ts/issues/21)

## [0.5.5](https://github.com/orcher-io/sdk-ts/compare/v0.5.4...v0.5.5) (2026-10-09)


### Features

* let a workflow clean up when it is cancelled ([#16](https://github.com/orcher-io/sdk-ts/issues/16)) ([dc6a9e8](https://github.com/orcher-io/sdk-ts/commit/dc6a9e8eb349f6067adde5365195d6359b2e86a5))

## [0.5.4](https://github.com/orcher-io/sdk-ts/compare/v0.5.3...v0.5.4) (2026-10-09)


### Features

* build on orcher-sdk-core 0.10, with a cleanup limit on cancellation ([#14](https://github.com/orcher-io/sdk-ts/issues/14)) ([cf3b8cf](https://github.com/orcher-io/sdk-ts/commit/cf3b8cff41a1589f85dcb92e73e6c0f635eb1046))

## [0.5.3](https://github.com/orcher-io/sdk-ts/compare/v0.5.2...v0.5.3) (2026-10-07)


### Bug Fixes

* say how a workflow ended, type zero-argument actor operations, and close six API gaps ([#10](https://github.com/orcher-io/sdk-ts/issues/10)) ([68065b3](https://github.com/orcher-io/sdk-ts/commit/68065b3ab164fdfee517aa2fb25273225c140d92))

## [0.5.2](https://github.com/orcher-io/sdk-ts/compare/v0.5.1...v0.5.2) (2026-10-05)


### Bug Fixes

* **deps:** build on orcher-sdk-core 0.9.0, which catches code that no longer replays a run ([#9](https://github.com/orcher-io/sdk-ts/issues/9)) ([268e6d3](https://github.com/orcher-io/sdk-ts/commit/268e6d3e6375d6996013f326b12f43ebed4ac715))
* report the steps each activation reached, so sdk-core can catch code that no longer replays a run ([#7](https://github.com/orcher-io/sdk-ts/issues/7)) ([878ae14](https://github.com/orcher-io/sdk-ts/commit/878ae141d6c2ce80bd6c36295095c8ef0b23c9a7))

## [0.5.1](https://github.com/orcher-io/sdk-ts/compare/v0.5.0...v0.5.1) (2026-10-04)


### Bug Fixes

* **deps:** send and receive messages up to 32 MiB with orcher-sdk-core 0.8.1 ([#3](https://github.com/orcher-io/sdk-ts/issues/3)) ([8d37cbc](https://github.com/orcher-io/sdk-ts/commit/8d37cbc74029435650681b76f7c8f21a2146cf8e))

## Changelog
