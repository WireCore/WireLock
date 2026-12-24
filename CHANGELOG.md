# Changelog

All notable changes to WireLock. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org).

## [Unreleased]

### Changed

- The extension moved into a new open source repository under the AGPL, as
  `apps/extension` of a monorepo with a dev container, lint, type check, unit
  and browser tests and CI. Existing vaults stay readable.
- New WireLock icon in the browser toolbar, on the unlock screen and in the
  README.
- New interface for popup and full page, built with WireLayer.
- WireLock now stays unlocked until you have not used it for 15 minutes; 5
  minutes, 1 hour and until the browser closes can be chosen. _Ask every time_
  and free numbers of minutes are gone: a stored value outside these choices
  counts as 15 minutes.
- Deleting asks first.
- Moving to the other storage location checks the copy before it switches, and
  never overwrites a different vault there.
- Each device keeps its own choice of the storage location. It used to be
  synced, so that a setup or move on one device switched the others too.

### Added

- A full page with sidebar, folder tree, list, details and settings.
- English user interface, and settings for language and colours.
- Printing the recovery key.
- Firefox build that starts (Firefox 153 or newer).

### Removed

- Website icons are no longer loaded from Google. Chrome shows the icons it has
  itself (new permission `favicon`), Firefox the first letter of the title.

### Fixed

- Using the popup extends the time until WireLock locks.
- A failed save shows a message and keeps your input, for example when the
  browser cloud is full or a note is too long for it.
- Addresses which would run script (`javascript:`, `data:`, `vbscript:`) are
  not saved or opened; an address without a scheme gets `https://`.
- Saving in two places at the same time, for example in the popup and on the
  full page, no longer drops entries from the list.
