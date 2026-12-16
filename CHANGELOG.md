# Changelog

All notable changes to this project are documented here.

---

## 0.8.0 — 2026-12-16

### Highlights

- **`T` works on jobs with parameters.** It lists every parameter with its default value, and only `y` starts the build, with exactly the values shown. Before, the parameters were not sent. ([72156ec](https://github.com/kud/jenkins-ink/commit/72156ec9e7d7bfeaac47942008871a705fd3fbe1))

### Behaviour changes

- `T` sends nothing when it cannot show every value: a parameter without a default, a password, a file, an unknown type, or a list too long for the screen. It says why and shows the `jenkins trigger` command to run instead. ([72156ec](https://github.com/kud/jenkins-ink/commit/72156ec9e7d7bfeaac47942008871a705fd3fbe1))
- The question before a trigger is now a panel instead of a footer line, for jobs without parameters too. ([72156ec](https://github.com/kud/jenkins-ink/commit/72156ec9e7d7bfeaac47942008871a705fd3fbe1))

---

## 0.7.0 — 2026-12-16

### Highlights

- **The explorer refreshes by itself while the selected build is running**, and stops when it ends. Your job, build and scroll position stay where they are. `t` still turns it on or off. Hosts make more requests while a running build is shown. ([0668ecb](https://github.com/kud/jenkins-ink/commit/0668ecbfbe0587a9f7db3e39bb271d4d3ba13339))

### Fixes

- **Actions on a job inside a folder could hit another job with the same short name.** With `acme/api-gateway/main` selected, `T` and `x` could trigger or abort the top-level `main`, and the panes showed its builds and logs. Every request now uses the full path, and the confirmation names the job. ([2d86418](https://github.com/kud/jenkins-ink/commit/2d86418fe2917753a18487c4c7083380976ea67d))
- `preselectJob` now matches the full job name; a bare last segment no longer selects a job inside a folder. ([2d86418](https://github.com/kud/jenkins-ink/commit/2d86418fe2917753a18487c4c7083380976ea67d))
- Large logs no longer freeze the keyboard: a 50,000-line log answers keys at once. ([2cf446b](https://github.com/kud/jenkins-ink/commit/2cf446bfa262cfd2b740fc1f422ea579ef29d303))
- Wrapped log lines no longer lose up to seven characters beside line numbers. ([866fbde](https://github.com/kud/jenkins-ink/commit/866fbde1c0fc4b1ac84da4326b8a6d64590fc50f))
- The panes say they are loading, instead of "Select a job", until the jobs arrive. ([0b321bf](https://github.com/kud/jenkins-ink/commit/0b321bfae06d7086bfdc7d8c96b6a30acd1a9697))

### Security

- Opening the browser no longer goes through a shell, and downloading an artifact refuses a name that contains a path and never overwrites a file. ([539a3a0](https://github.com/kud/jenkins-ink/commit/539a3a04de23145cc2e9d5cfa73363c70b484ef8))

<details>
<summary>Internal (3 commits)</summary>

- Moved development to Ink 8, documented the components, and added a shared leak check. ([e797390](https://github.com/kud/jenkins-ink/commit/e797390c391af95c19181b8a1ce5ffdea66d2f04), [c5f6ed7](https://github.com/kud/jenkins-ink/commit/c5f6ed7dc5025a67cb59ad595b22cb256ec88981), [f138395](https://github.com/kud/jenkins-ink/commit/f1383950975e972f77bedf4698173b11f3ae7eda))

</details>

---

## 0.6.0 — 2026-11-09

### Highlights

- **List filtering now works vim-style on the jobs and builds panes.** `/` filters live, `↵` keeps the filter, `esc` clears it; the old `b` and `B` build-filter keys are gone, and `onFocus` reports a kept filter as a layer. `@kud/ink-ui` moves to 0.31.0. ([f76ff11](https://github.com/kud/jenkins-ink/commit/f76ff11cf2b66dfb59626b2dfcfff1ebbab571ca))

### Fixes

- **`@kud/jenkins` is now a peer dependency (`^2.2.0`).** The host installs the one core copy and `JenkinsBody` uses it, so a core minor release no longer needs a jenkins-ink release, and hosts stop hitting the duplicate `JenkinsClient` type error that 0.4.0 also fixed. A host must have `@kud/jenkins` 2.2.0 or later installed; npm 7+ adds it automatically. ([08f04af](https://github.com/kud/jenkins-ink/commit/08f04af63c997af59ca213ac8b1f46990dcd3884))

---

## 0.5.0 — 2026-09-14

### Highlights

- **`JenkinsBody` no longer binds `q`.** Quitting belongs to the host, which mounts `@kud/ink-ui`'s `useAppKeys` and calls `onExit` from its own peel; overlays, confirms and text modes close on `esc` alone, never on `q`. The body reports its own layers through `onFocus({ layer, typing })` so the host can stand its keys down while a letter is a letter. A host on 0.4.x that relied on `q` closing the body must wire its peel before taking this. `@kud/ink-ui` pinned to 0.27.0. ([c95b6e7](https://github.com/kud/jenkins-ink/commit/c95b6e76afa9ef07f1704255e5720afdd88fe815))

---

## 0.4.0 — 2026-08-19

### Fixes

- **A host pinned to `@kud/jenkins` 2.1.0 now compiles.** `JenkinsBody` takes a `client` prop, so its type has to agree with the client the host constructs — and this package pinned 2.0.0 exactly. With exact pins npm cannot dedupe, so a consumer that moved to 2.1.0 ended up with two copies of `JenkinsClient` in its tree and a type error on a private field, with nothing in the message to suggest the nested copy was the cause. Measured on `@kud/jenkins-cli`, where it was the whole reason the upgrade could not land. ([78ff4c1](https://github.com/kud/jenkins-ink/commit/78ff4c18f7691715be15a0621c683bc2aede491f))

> [!NOTE]
> The bug fixes in `@kud/jenkins` 2.1.0 — stray slashes in job names, and the bogus `Authorization` header on an anonymous connection — do **not** reach you by upgrading this package. Nothing here constructs a client; every request is made through the one you pass to `JenkinsBody`. Upgrade `@kud/jenkins` in your own project to get them.

<details>
<summary>Internal (1 commit)</summary>

- `Panel` in `chrome.tsx` now comes from the shared `@kud/ink-ui` implementation rather than a local copy (`@kud/ink-ui` 0.6.0 → 0.9.0). Re-exported unchanged, so `import { Panel } from "@kud/jenkins-ink"` is unaffected. ([0fb5f48](https://github.com/kud/jenkins-ink/commit/0fb5f48d40f590af8ac675a357e13492a817f05f))

</details>

---
