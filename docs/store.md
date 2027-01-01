# The entry in the Chrome Web Store

What to enter in the
[developer dashboard](https://chrome.google.com/webstore/devconsole). WireLock is only in the Chrome Web
Store, as
[kbfhfaiogldnljcdnbfbahdmadnckfob](https://chromewebstore.google.com/detail/kbfhfaiogldnljcdnbfbahdmadnckfob).
How a version gets there is in [releasing.md](releasing.md#the-chrome-web-store).

Everything here has to match [privacy.md](privacy.md) and what the extension does: the store removes
extensions whose answers contradict that. So a change of permissions, requests or stored data changes this
page too.

## Package

Name and short description come from the package, in both languages. The name may have 75 characters, the
short description 132.

| Field                       | Text                                                                         |
| --------------------------- | ---------------------------------------------------------------------------- |
| Name                        | WireLock                                                                     |
| Short description (English) | Encrypted bookmarks and notes, protected by a master password.               |
| Short description (German)  | Verschlüsselte Lesezeichen und Notizen, geschützt durch ein Master-Passwort. |

The short description is `description` in `apps/extension/public/_locales/*/messages.json`.

## Store listing

Choose the language at the top, and enter description and screenshots for each one.

### Description, English

```text
WireLock keeps your bookmarks and notes encrypted. You choose a master password. Titles, addresses, notes and the names of your folders are encrypted in your browser before they are stored.

You decide where they are stored:
• only in this browser, without an account
• in your browser's own sync storage, with room for about 200 bookmarks
• on the server in WireCloud or a WireLock server which you run yourself, for several devices and for sharing

What you can do:
• save the current page, any address or all tabs of a window
• write notes, and sort everything into folders, tags and several vaults
• search titles, addresses, notes and tags
• import bookmarks from the browser or from an HTML file, and export them
• restore deleted entries for 30 days
• make an encrypted backup with a password of its own
• unlock with a passkey, if your device supports it
• share vaults with people and teams of an organisation, if you use a server

Link check: if you switch it on, WireLock finds bookmarks whose page is gone. Your browser then calls up the address of each bookmark, so these sites see a request from you. It is off at first, needs your permission for all websites, and runs only when you click.

Privacy: no analytics and no advertising. WireLock contacts only the server you connect to and, during a link check, the addresses of your bookmarks. If your server signs people in through WireCloud, the account service of WireCore, its sign-in page opens in a window.

Please note:
• If you lose both your master password and your recovery key, and no passkey or unlocked browser is left, nobody can open your private vaults.
• The encryption has not been independently audited.
• Vaults of versions up to 0.2.0 are not read. Copy what you need before you update.

WireLock is open source under the AGPL. Source, guide for the server, and known limits: https://github.com/WireCore/WireLock
```

### Description, German

```text
WireLock bewahrt deine Lesezeichen und Notizen verschlüsselt auf. Du wählst ein Master-Passwort. Titel, Adressen, Notizen und die Namen deiner Ordner werden in deinem Browser verschlüsselt, bevor sie gespeichert werden.

Du entscheidest, wo sie liegen:
• nur in diesem Browser, ohne Konto
• im Sync-Speicher deines Browsers, mit Platz für etwa 200 Lesezeichen
• auf dem Server in WireCloud oder einem eigenen WireLock-Server, für mehrere Geräte und zum Teilen

Das kannst du damit tun:
• die aktuelle Seite, eine beliebige Adresse oder alle Tabs eines Fensters speichern
• Notizen schreiben und alles in Ordner, Tags und mehrere Tresore sortieren
• in Titeln, Adressen, Notizen und Tags suchen
• Lesezeichen aus dem Browser oder einer HTML-Datei importieren und wieder exportieren
• gelöschte Einträge 30 Tage lang wiederherstellen
• ein verschlüsseltes Backup mit eigenem Passwort anlegen
• mit einem Passkey entsperren, wenn dein Gerät das unterstützt
• mit einem Server: Tresore mit Personen und Teams einer Organisation teilen

Links prüfen: Wenn du es einschaltest, findet WireLock Lesezeichen, deren Seite es nicht mehr gibt. Dein Browser ruft dann die Adresse jedes Lesezeichens auf, diese Seiten sehen also eine Anfrage von dir. Das ist anfangs aus, braucht deine Erlaubnis für alle Websites und läuft nur, wenn du klickst.

Datenschutz: keine Analyse und keine Werbung. WireLock spricht nur mit dem Server, den du verbindest, und beim Prüfen der Links mit den Adressen deiner Lesezeichen. Meldet dein Server über WireCloud an, den Kontodienst von WireCore, öffnet sich dessen Anmeldeseite in einem Fenster.

Gut zu wissen:
• Verlierst du Master-Passwort und Recovery-Key und sind deine Tresore auch nirgends mehr entsperrt oder per Passkey zu öffnen, kann niemand mehr deine privaten Tresore öffnen.
• Die Verschlüsselung wurde nicht unabhängig geprüft.
• Tresore aus Versionen bis 0.2.0 werden nicht gelesen. Kopiere vor dem Update heraus, was du brauchst.

WireLock ist Open Source unter der AGPL. Quellcode, Anleitung für den Server und bekannte Grenzen: https://github.com/WireCore/WireLock
```

### Other fields

| Field          | Value                                                                             |
| -------------- | --------------------------------------------------------------------------------- |
| Category       | _Tools_, or leave what the entry has already                                      |
| Store icon     | `apps/extension/public/icon/128.png`                                              |
| Screenshots    | `docs/images/en-*.png` and `docs/images/de-*.png`: page, popup, sharing, settings |
| Homepage URL   | `https://github.com/WireCore/WireLock`                                            |
| Support URL    | `https://github.com/WireCore/WireLock/issues`                                     |
| Mature content | No                                                                                |

The store takes one to five screenshots for each language, 1280×800 or 640×400, without a border.
Promotional pictures (440×280 and 1400×560) are optional. There are none yet. Without the small one, the store
shows an extension after those that have one.

## Privacy practices

### Single purpose

> WireLock stores the user's bookmarks and notes encrypted, and lets the user find, organise, sync and share
> them. Every feature works on these saved entries.

### Reasons for the permissions

| Permission                                             | Reason to enter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`                                              | Stores the encrypted vaults and the settings. If the user connects to a server, also its address, the user's e-mail address, the session token and, for organisations, their names, teams and roles, all of this without encryption, because the sync also works while WireLock is locked. While WireLock is unlocked, the key is in the session storage, which is only in memory.                                                                                                                                                      |
| `tabs`                                                 | Reads the address and title of the current tab when the user opens the popup or saves the page, and those of all tabs of the window when the user chooses "Save tabs". Also finds an open WireLock tab, to switch to it instead of opening another one, and recognises its own sign-in window by its address. Only what the user saves is stored.                                                                                                                                                                                       |
| `alarms`                                               | Locks WireLock after the time the user has chosen, deletes entries after 30 days in the trash, and syncs with the user's server at regular times.                                                                                                                                                                                                                                                                                                                                                                                       |
| `contextMenus`                                         | Adds "Save to WireLock" to the menu of pages and links. The user can switch it off.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `unlimitedStorage`                                     | An account can hold 50,000 encrypted entries, which is more than the 10 MB that storage.local allows otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `identity`                                             | Opens the sign-in window with launchWebAuthFlow if the user's server signs people in through WireCloud. The Google account of the browser is not used.                                                                                                                                                                                                                                                                                                                                                                                  |
| `favicon`                                              | Shows the website icons the browser already has beside the bookmarks, so that no website or service has to be asked for them.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `bookmarks` (optional)                                 | Asked for only when the user imports bookmarks from the browser. WireLock only reads them and gives the permission back right afterwards.                                                                                                                                                                                                                                                                                                                                                                                               |
| Host permission `http://*/*`, `https://*/*` (optional) | Nothing is granted at installation. (1) When the user connects to their own WireLock server, only the address of that server is requested. It is not known beforehand, as everybody can run a server. (2) When the user switches on "Check links", access to all sites is requested, because the bookmarks can lead anywhere. WireLock then sends a request without cookies to each bookmark, after a click, and looks only at the status of the answer. It never runs scripts in pages. Switching the check off gives the access back. |

### Remote code

**No, I am not using remote code.** All scripts are in the package, also the WebAssembly for Argon2id. The
policy of the extension is `script-src 'self' 'wasm-unsafe-eval'`, and `scripts/extension-check.mjs` checks
that before a package is made.

### Data usage

The form asks which types of data the extension collects. The policy of the store also counts what is only
handled on the device or sent to the user's own server, so these are ticked:

| Type in the form                    | Answer | Why                                                                                                                                                                                   |
| ----------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Personally identifiable information | Yes    | The e-mail address for signing in to the user's server. In an organisation also the e-mail addresses of other members and of invited people, and with WireCloud the names of members. |
| Health information                  | No     |                                                                                                                                                                                       |
| Financial and payment information   | No     |                                                                                                                                                                                       |
| Authentication information          | Yes    | Login password, codes and session token for the user's server. The master password is used on the device only.                                                                        |
| Personal communications             | No     |                                                                                                                                                                                       |
| Location                            | No     | It is not asked for. A server sees the IP address of each request, as always on the web.                                                                                              |
| Web history                         | Yes    | Not the history of the browser, but addresses and titles of pages which the user saves, and requests to them by the link check.                                                       |
| User activity                       | No     | Clicks and input are not recorded. The server of an organisation notes who changed which entry, for its owners and admins, see below.                                                 |
| Website content                     | Yes    | Titles and links which the user saves. The content of pages is not read.                                                                                                              |

All three statements below it are true, tick them: no sale or transfer to third parties outside of the approved
use cases, no use for anything but the single purpose, no use for creditworthiness or lending.

### Privacy policy

`https://github.com/WireCore/WireLock/blob/main/docs/privacy.md`

It opens only once the repository is public.

## Distribution

- **Visibility:** _Private_ for the trusted testers first, then _Public_, see
  [releasing.md](releasing.md#the-chrome-web-store).
- **Regions:** all. **In-app purchases:** no.

## The account

These are set for the whole account of the publisher, not for this entry: a verified contact e-mail address,
which the store shows, the statement whether the publisher is a trader under EU law, and two-step
verification, without which nothing can be published.

## Where a reviewer may ask

- **Access to all sites** makes a review take longer. The reason above says why single addresses are not
  enough: every bookmark can be on another host, and the browser would ask for each of them.
- **`http`:** the store wants user data sent over a secure connection. WireLock connects to a server over
  `https` only, except on `localhost`. The link check does call up bookmarks which are saved with `http`, as
  their page has no other address.
- **Data at rest:** the FAQ of the store asks for strong encryption. Vaults and entries have that. The session
  token, the e-mail address, the address of the server, the names, teams and roles of organisations and the
  settings are in the storage of the extension without it, because the sync also works while WireLock is
  locked. [privacy.md](privacy.md#what-is-not-encrypted) says so.
- **User activity:** in an organisation, the server keeps for 90 days who created, changed or deleted which entry,
  by internal IDs, and shows it to owners and admins. The answer above takes the type to mean clicks, mouse
  movements and keystrokes. Compare that with the examples in the form, which the pages below do not show. If
  they include such a log, tick it: the policy describes it.
- **Consent:** WireLock asks in its own pages before it handles anything: where to store the entries, which
  server to connect to, and, for the link check, with a text about what others see.

## Sources

Read on 2026-12-29:

- [Listing](https://developer.chrome.com/docs/webstore/cws-dashboard-listing),
  [images](https://developer.chrome.com/docs/webstore/images),
  [name](https://developer.chrome.com/docs/extensions/reference/manifest/name) and
  [short description](https://developer.chrome.com/docs/extensions/reference/manifest/description)
- [Privacy practices](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy),
  [program policies](https://developer.chrome.com/docs/webstore/program-policies/policies),
  [FAQ on user data](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq),
  [remote code](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)
- [Distribution](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution),
  [updates](https://developer.chrome.com/docs/webstore/update),
  [rollback](https://developer.chrome.com/docs/webstore/rollback),
  [review](https://developer.chrome.com/docs/webstore/review-process),
  [traders](https://developer.chrome.com/docs/webstore/program-policies/trader-disclosure)

These pages name no limit for the long description or for the reasons, and not the exact wording of the data
form. The types in the table are those we know from the dashboard: compare them with what it shows.
