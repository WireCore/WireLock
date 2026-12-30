# Releasing WireLock

For maintainers. A pushed tag starts `.github/workflows/release.yml`, which checks everything, builds the
images and the zips, and publishes them. Only the Chrome Web Store is done by hand.

Tags are `X.Y.Z` or `X.Y.Z-rc.N`, without a `v`. All jobs, those of the CI too, are skipped while the
repository is private.

## One-time setup

The repository has to be `WireCore/WireLock`: the workflow refuses any other name.

1. **Create it empty and private**, without README, licence and `.gitignore`.
2. **Push `main` without its last commit**, and look through what is there now:

    ```bash
    git push origin main~1:refs/heads/main
    ```

    The last commit comes in step 7. It starts the first CI run, which this push cannot do: a run keeps the
    state "private" of the moment when it was made, and running it again later skips its jobs again.

3. **Docker Hub:** the account or organisation `wirecore` with the public repositories `wirelock` and `wirelock-cli`, and
   an access token which can read and write there.
4. **Make the repository public:** _Settings → General → Danger Zone → Change visibility_. On the free plan of
   GitHub, the next steps exist only for public repositories.
5. **Private vulnerability reporting:** _Settings_, the security section. `SECURITY.md` leads people there. Open
   _Security → Report a vulnerability_ once to see that it works.
6. **Environment:** _Settings → Environments → New environment_, name `release`.
    - No required reviewers. Two jobs use the environment, and each would wait.
    - _Selected branches and tags_, with one rule of the type _Tag_: `[0-9]*`.
    - Environment secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. The registry of GitHub needs none.
7. **Push the last commit** with `git push origin main`, and wait for the CI: the jobs `node`, `image` and
   `e2e (1)` to `e2e (4)` have to be green.
8. **Rules:** _Settings → Rules → Rulesets_.
    - For the branch `main`: a pull request with the checks `node`, `image` and `e2e (1)` to `e2e (4)`, no deletion, no force
      push.
    - For the tags `[0-9]*`: restrict creations, updates and deletions.
    - Put _Repository admin_ on the bypass list of both. Admins can then push to `main`, make tags, and take one
      back after a failed run. Nobody else can.
    - **Give nobody write access who may not release.** These rules do not cover the files of a release: whoever
      may write in the repository can change them, before and after it is published, and can push images to
      `ghcr.io` with a workflow of their own.
9. **Packages:** the organisation has to allow public packages (_Settings → Packages_ of the organisation).

After the first candidate, the packages `wirelock` and `wirelock-cli` on `ghcr.io` are private. Open each one
under _Packages_ of the organisation, then _Package settings → Change visibility → Public_. This cannot be
undone. Then try it without being signed in:

```bash
docker logout ghcr.io
docker pull ghcr.io/wirecore/wirelock:0.3.0-rc.1
docker pull ghcr.io/wirecore/wirelock-cli:0.3.0-rc.1
```

## Make a release

First a candidate, `X.Y.Z-rc.1`. If it is good, the final version from the same source: only the version and
the changelog change.

1. **Changelog.** The version needs a section in `CHANGELOG.md`, which becomes the text of the release. The
   final version has everything new since the last final one. A candidate only says what to try. For the final
   version, put the date in place of "not released yet": without one, no final version is released. See what it
   will say:

    ```bash
    docker compose exec wirelock_dev sh -c 'cd /workspace && node scripts/release-notes.mjs X.Y.Z'
    ```

2. **Version**, in all packages:

    ```bash
    docker compose exec wirelock_dev sh -c 'cd /workspace && node scripts/version.mjs set X.Y.Z && node scripts/version.mjs check'
    ```

3. **Helper images.** Before a candidate, look whether the three images with a digest in `release.yml` (QEMU,
   BuildKit and the scanner for the SBOM) have a newer version, and put in its tag and digest. Dependabot
   renews only the actions.

    ```bash
    docker buildx imagetools inspect moby/buildkit:vX.Y.Z --format '{{.Manifest.Digest}}'
    ```

4. **Commit and push to `main`**, and wait until the CI is green.
5. **[Check by hand](#check-by-hand)** what no test can.
6. **Tag.** One tag at a time: if one release runs and another one waits, a third tag cancels the waiting one.

    ```bash
    git tag X.Y.Z
    git push origin X.Y.Z
    ```

7. **Watch the run** under _Actions → Release_:

    | Job        | What it does                                                                                      |
    | ---------- | ------------------------------------------------------------------------------------------------- |
    | `verify`   | The tag fits the source, is on `main` and new. The changelog has it, a final version with a date. |
    | `checks`   | The whole CI once more.                                                                           |
    | `images`   | Tries the server out, then pushes both images to both registries, without a tag, and starts them. |
    | `packages` | Packs the extension for Chrome and Firefox, checks it, and keeps the zips with the run.           |
    | `draft`    | Puts the zips into a draft of the release.                                                        |
    | `publish`  | Compares the draft with what `packages` has made, tags the images, then publishes the release.    |

8. **Look at the result:** the release has two zips, `SHA256SUMS` and the right text. A candidate is marked as
   a pre-release. Both images can be pulled from both registries. A final version is also `X.Y` and `latest`,
   a candidate is not.
9. For a final version: [the store](#the-chrome-web-store).

## When a run stops

| It stopped in                   | What is public                     | What to do                                                                                                          |
| ------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `verify`, `checks`              | Nothing                            | For a passing cause such as the network: **Re-run failed jobs**. If the source has to change: see below.            |
| `images`, `packages`, `draft`   | Nothing. Perhaps there is a draft. | **Re-run failed jobs**. If the source has to change: see below.                                                     |
| `publish`                       | Perhaps images, but no release yet | **Re-run failed jobs** in this same run. It has the same images and finishes the work. If it cannot: a new version. |
| `publish`, "nothing left to do" | Everything                         | Nothing. The release is there.                                                                                      |

- **Re-run failed jobs** works for 30 days. The zips stay with the run as long, unless the repository is set to
  keep artifacts for less time (_Settings → Actions → General_). Until then, whoever is signed in to GitHub can
  download them there.
- **Never use "Re-run all jobs"**, and never run the single job `images` or `checks` again, once `publish` has
  begun. That makes new images, and the workflow then refuses the version for good, because a published
  version never gets other images.
- **If the source has to change** and `publish` has not begun, this version is not published yet. Delete its draft on
  the page of releases, if there is one, and the tag, as an admin of the repository. Then correct `main` and tag
  again:

    ```bash
    git push origin :refs/tags/X.Y.Z
    git tag -d X.Y.Z
    ```

- Otherwise take a **new version**, and delete the draft of the old one on the page of releases.

## The Chrome Web Store

Only final versions go there. In the manifest, a candidate has the same number as its final version, and the
store takes each number only once. The texts and answers are in [store.md](store.md).

1. Download `wirelock-extension-X.Y.Z-chrome.zip` and `SHA256SUMS` from the release and check them:
   `sha256sum --check --ignore-missing SHA256SUMS`. The same checksum has to be in the log of the job `packages`
   of this release, in the step _Add the checksums_. It is the package that was tested, so do not build
   another one.
2. In the [dashboard](https://chrome.google.com/webstore/devconsole), open WireLock, then _Package → Upload new
   package_.
3. Compare _Store listing_ and _Privacy practices_ with [store.md](store.md).
4. _Submit for review_. Mostly it takes a few days, but it can take weeks. If you clear the check mark for
   publishing at once, you have 30 days after the review to publish it yourself.

**From the testers to everybody:** set _Distribution → Visibility_ from _Private_ to _Public_ and submit again. The
way back is longer: unpublish, set _Private_, publish. To be public again after that, it needs a new version
and a new review.

An update which asks for more permissions is switched off in the browser until the user agrees.

## Take a release back

What is published may have been installed already. So the way is a new, corrected version, never another
content under the same number.

- **At once:** edit the release on GitHub and write at the top what is wrong and which version to use. If an
  older final version is the better choice, open that one and choose _Set as the latest release_.
- **Images:** `latest` and `X.Y` move to the corrected version by themselves. To set them back before that, with
  the older version in place of `A.B.C`, for `wirelock` and `wirelock-cli`, on Docker Hub and on `ghcr.io`:

    ```bash
    docker buildx imagetools create -t wirecore/wirelock:latest wirecore/wirelock:A.B.C
    ```

    A server whose database was changed by the newer version cannot simply go back, see
    [self-hosting.md](self-hosting.md#going-back).

- **Store:** _Package → Roll back to previous version_ publishes the previous version again within minutes and
  without a review, under a new number that you choose. The next release needs a higher one. Do this only if
  the older version can read what the newer one has stored. **Never go back behind 0.3.0:** older versions
  cannot open its vaults. If in doubt, use _Unpublish_, which only stops new installations, and submit a
  corrected version.

## Check by hand

The browser tests run in Chromium and replace the questions of the browser. So look at these before each
final version, with the zip of its candidate:

- **Chrome and Edge:** the popup from the toolbar, _Save to WireLock_ in the context menu, Alt+Shift+L.
- **Chrome and Edge:** set up a passkey, lock, and unlock with it, from the popup and from the full page.
- **Chrome, Edge and Firefox:** with a server connected, switch the check of links on and off. The connection to
  the server has to stay. Its permission is asked for again in the same click, which tests cannot show.
- **Chrome, Edge and Firefox:** import bookmarks from the browser. It asks for the permission.
- **Firefox:** set up a vault, save an entry, lock, unlock. It must not offer to save the
  master password. Open _Open source licences_ in the settings.
- **A server with a real certificate** behind a proxy: connect two devices, save on one, see it on the other.
- **WireCloud**, if there is a server with it: sign in and out.
- **An update** of an installed version with real entries: they are all still there.
