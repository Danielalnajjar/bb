# Antigravity Gemini 4 native voice: building and adopting the plugin bundle

Gemini 4 original-recording support has two parts.

- The app (`apps/app`, `packages/domain`) stops transcribing for Antigravity Gemini 4 and attaches the recording as an audio file.
- The ACP bridge (`packages/provider-bridge-acp`) tells Gemini 4 to listen to that file. The bridge ships inside the external `antigravity-provider` plugin's host bundle, not in the host daemon.

Nothing in the host daemon changes. Adopting the bridge means rebuilding and reloading the plugin.

## Build

The plugin source stays in the skills repository and is not edited. Build the bundle from an exact skills revision against this checkout's plugin SDK:

```sh
node scripts/build-antigravity-carry.mjs --skills <skills checkout> --out <new empty directory> [--rev <skills revision>]
```

The script archives the plugin at the revision, packs `packages/plugin-sdk`, points the copy's SDK dependency at the tarball in `vendor/`, installs offline, runs `bb plugin build`, and checks that the host bundle contains the audio bridge. `<out>/plugin` is the installable plugin; `<out>/manifest.json` records the bb commit, skills commit, plugin tree, stock SDK pin, tarball and bundle SHA-256 and the bundle `artifactDigest`. Rebuilding the same inputs gives the same digest. Commit or stash `packages`, `apps` and `scripts` first, or pass `--allow-dirty` and the manifest records `bbDirty: true`.

Install on each host with `bb plugin install <out>/plugin --yes`. The plugin reloads without restarting bb or the host daemon.

## Adoption order

1. Build the bundle and note the `artifactDigest`.
2. Install it on every host that runs Antigravity. An app that has not been updated still transcribes Gemini 4 recordings, so no audio reaches the new bridge yet.
3. Deploy the app.

Either order is safe on mixed versions. An updated app with the stock plugin sends the recording as a `resource_link`, which Gemini 4 already reads through Antigravity, so no audio is dropped. An old app with the new plugin sends transcribed text only.

## Rollback

1. Revert the app first so recordings are transcribed again.
2. Reinstall the stock plugin build, or reinstall without the SDK override.

## After a plugin SDK release that contains the bridge

Bump the plugin's `@get-bb/plugin-sdk` dependency in the skills repository to that release, refresh its lockfile, and stop using this script.
